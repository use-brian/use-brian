-- [COMP:api/native-turn-frame] Retain only owner-bound, token-fenced admitted native replies.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;
DO $admitted_reply_retention_prerequisites$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_event_trigger WHERE evtenabled<>'D') THEN RAISE EXCEPTION 'admitted_reply_retention_unreviewed_ddl_trigger'; END IF;
END $admitted_reply_retention_prerequisites$;
DO $admitted_reply_retention$
DECLARE original pg_proc; successor pg_proc; fingerprint text; definition text; edit record; body text;
BEGIN
 LOCK TABLE public.native_turn_contract_helpers IN SHARE ROW EXCLUSIVE MODE;
 IF public.native_turn_publication_contract() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
  OR public.native_retained_helpers_current() IS NOT TRUE OR public.native_conversation_conversion_contract() IS NOT TRUE
 THEN RAISE EXCEPTION 'admitted_reply_retention_predecessor_contract_changed'; END IF;
 FOR edit IN SELECT * FROM (VALUES
  ('lock_native_session_context_publication(uuid,uuid)',true,'
DECLARE actor uuid:=nullif(current_setting(''app.current_user_id'',true),'''')::uuid;parent jsonb;
BEGIN
','
DECLARE actor uuid:=nullif(current_setting(''app.current_user_id'',true),'''')::uuid;parent jsonb;
BEGIN

 IF to_regclass(''pg_temp.native_admitted_reply_retention'') IS NOT NULL THEN
 DECLARE binding jsonb; carrier pg_catalog.pg_class; owner_id oid; r public.sessions; destination jsonb; n bigint;
 BEGIN
  SELECT * INTO STRICT carrier FROM pg_catalog.pg_class WHERE oid=to_regclass(''pg_temp.native_admitted_reply_retention'');
  SELECT relowner INTO STRICT owner_id FROM pg_catalog.pg_class WHERE oid=''public.sessions''::regclass;
  IF carrier.relowner IS DISTINCT FROM owner_id OR carrier.relkind<>''r'' OR carrier.relpersistence<>''t''
   OR carrier.relnamespace IS DISTINCT FROM pg_my_temp_schema() OR carrier.relrowsecurity OR carrier.relforcerowsecurity
   OR NOT pg_has_role(session_user,owner_id,''USAGE'')
   OR EXISTS(SELECT 1 FROM pg_catalog.pg_proc WHERE oid=''public.lock_native_session_context_publication(uuid,uuid)''::regprocedure
    AND proowner IS DISTINCT FROM owner_id)
   OR EXISTS(SELECT 1 FROM pg_catalog.pg_proc WHERE oid=''public.conversation_prepare_publications(uuid,uuid,jsonb)''::regprocedure
    AND proowner IS DISTINCT FROM owner_id)
   OR EXISTS(SELECT 1 FROM aclexplode(carrier.relacl) a WHERE a.grantee<>owner_id OR a.grantor<>owner_id)
   OR EXISTS(SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid=carrier.oid AND a.attnum>0
    AND (a.attnum<>1 OR a.attname<>''binding'' OR a.atttypid<>''jsonb''::regtype OR NOT a.attnotnull
     OR a.attisdropped OR a.attgenerated<>'''' OR a.attidentity<>'''' OR a.attacl IS NOT NULL))
   OR (SELECT count(*) FROM pg_catalog.pg_attribute a WHERE a.attrelid=carrier.oid AND a.attnum>0)<>1
   OR EXISTS(SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid=carrier.oid)
   OR EXISTS(SELECT 1 FROM pg_catalog.pg_rewrite WHERE ev_class=carrier.oid)
   OR EXISTS(SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid=carrier.oid)
   OR EXISTS(SELECT 1 FROM pg_catalog.pg_inherits WHERE inhrelid=carrier.oid OR inhparent=carrier.oid)
  THEN RAISE EXCEPTION ''native_admitted_reply_carrier_invalid'' USING ERRCODE=''42501'';END IF;
  SELECT count(*) INTO n FROM pg_temp.native_admitted_reply_retention;
  IF n<>1 THEN RAISE EXCEPTION ''native_admitted_reply_binding_invalid'' USING ERRCODE=''42501'';END IF;
  SELECT t.binding INTO STRICT binding FROM pg_temp.native_admitted_reply_retention t;

  IF jsonb_typeof(binding) IS DISTINCT FROM ''object''
   OR NOT binding ?& ARRAY[''workspaceId'',''sessionId'',''actorUserId'',''assistantId'',''turnToken'',''parent'',''sources'',''destination'']
   OR binding-ARRAY[''workspaceId'',''sessionId'',''actorUserId'',''assistantId'',''turnToken'',''parent'',''sources'',''destination'']<>''{}''
   OR binding->>''workspaceId'' IS DISTINCT FROM w::text OR binding->>''sessionId'' IS DISTINCT FROM s::text
   OR actor IS NULL OR binding->>''actorUserId'' IS DISTINCT FROM actor::text
   OR binding->>''assistantId'' IS NULL OR binding->>''assistantId'' IS DISTINCT FROM nullif(current_setting(''app.v2_assistant_id'',true),'''')
   OR binding->>''turnToken'' IS NULL OR NOT pg_input_is_valid(binding->>''turnToken'',''uuid'')
   OR nullif(current_setting(''app.application_id'',true),'''') IS NOT NULL
   OR nullif(current_setting(''app.public_share_root'',true),'''') IS NOT NULL
   OR entity_derivation_envelope_valid(binding->''parent'') IS NOT TRUE
   OR binding#>>''{parent,workspaceId}'' IS DISTINCT FROM w::text OR binding#>>''{parent,assistantId}'' IS NOT NULL
   OR binding#>>''{parent,userId}'' IS NOT NULL AND binding#>>''{parent,userId}'' IS DISTINCT FROM actor::text
   OR jsonb_typeof(binding->''sources'') IS DISTINCT FROM ''array'' OR jsonb_array_length(binding->''sources'') NOT BETWEEN 1 AND 4096
  THEN RAISE EXCEPTION ''native_admitted_reply_binding_invalid'' USING ERRCODE=''42501'';END IF;
  PERFORM id FROM public.workspaces WHERE id=w FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION ''scope_source_changed'' USING ERRCODE=''42501'';END IF;
  SELECT * INTO r FROM public.sessions WHERE workspace_id=w AND id=s FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION ''scope_source_changed'' USING ERRCODE=''42501'';END IF;
  destination:=jsonb_build_object(''assistantId'',r.assistant_id,''channelType'',r.channel_type,''channelId'',r.channel_id,
   ''userId'',r.user_id,''contextGroupId'',r.context_group_id,''contextProjectId'',r.context_project_id,''contextCompartments'',r.context_compartments);
  IF r.channel_type IS DISTINCT FROM ''web'' OR binding->''destination'' IS DISTINCT FROM destination
   OR r.last_turn_lease_token IS DISTINCT FROM (binding->>''turnToken'')::uuid
   OR (r.turn_lease_token IS NOT DISTINCT FROM (binding->>''turnToken'')::uuid AND r.status=''running''
    OR r.turn_lease_token IS NULL AND r.turn_end_reason=''stopped_by_user'') IS NOT TRUE
   OR r.turn_assistant_id IS NOT NULL AND r.turn_assistant_id::text IS DISTINCT FROM binding->>''assistantId''
  THEN RAISE EXCEPTION ''scope_source_changed'' USING ERRCODE=''42501'';END IF;
  RETURN binding->''parent'';
 END;
 END IF;
','d22addc38167c2817ce61484bbf4faaebd5d344bb0ddb73fbdbcbe1ef9e7524a','{"probin":null,"procost":100,"prokind":"f","proname":"lock_native_session_context_publication","prorows":0,"pronargs":2,"proconfig":["search_path=pg_catalog, public, pg_temp"],"proretset":false,"prosecdef":true,"prorettype":"3802","prosqlbody":null,"prosupport":"-","proargmodes":null,"proargnames":["w","s"],"proargtypes":["2950","2950"],"proisstrict":false,"proparallel":"u","protrftypes":null,"provariadic":"0","provolatile":"v","proleakproof":false,"proallargtypes":null,"proargdefaults":null,"pronargdefaults":0}'::jsonb,true),
  ('conversation_prepare_publications(uuid,uuid,jsonb)',true,'
 result jsonb;deadline timestamptz;privacy jsonb;seeds jsonb;frontier jsonb;edges jsonb:=''[]'';batch jsonb;
BEGIN
','
 result jsonb;deadline timestamptz;privacy jsonb;seeds jsonb;frontier jsonb;edges jsonb:=''[]'';batch jsonb;
BEGIN

 IF to_regclass(''pg_temp.native_admitted_reply_retention'') IS NOT NULL THEN
 DECLARE binding jsonb;
 BEGIN
  -- The lock authenticates the carrier before any read, including completion.
  parent:=public.lock_native_session_context_publication(w,s);
  SELECT t.binding INTO STRICT binding FROM pg_temp.native_admitted_reply_retention t;
  IF jsonb_typeof(commands) IS DISTINCT FROM ''array'' OR jsonb_array_length(commands) NOT BETWEEN 1 AND 2
  THEN RAISE EXCEPTION ''scope_evidence_missing'' USING ERRCODE=''22023'';END IF;
  FOR command IN SELECT value FROM jsonb_array_elements(commands) LOOP
   IF jsonb_typeof(command) IS DISTINCT FROM ''object'' OR command-ARRAY[''producer'',''sources'',''target'']<>''{}''
    OR NOT command ?& ARRAY[''producer'',''sources'',''target''] OR jsonb_typeof(command->''producer'') IS DISTINCT FROM ''string''
   THEN RAISE EXCEPTION ''scope_evidence_missing'' USING ERRCODE=''22023'';END IF;
   producer:=command->>''producer'';sources:=command->''sources'';target:=command->''target'';
   IF length(btrim(producer)) NOT BETWEEN 1 AND 256 OR jsonb_typeof(sources) IS DISTINCT FROM ''array''
    OR jsonb_array_length(sources) NOT BETWEEN 1 AND 4096
    OR entity_derivation_envelope_valid(target) IS NOT TRUE OR target->>''workspaceId'' IS DISTINCT FROM w::text
    OR target->>''assistantId'' IS NOT NULL OR target->>''userId'' IS NOT NULL AND target->>''userId'' IS DISTINCT FROM actor::text
    OR parent->>''userId'' IS NOT NULL AND parent->>''userId'' IS DISTINCT FROM target->>''userId''
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(sources) original
     WHERE NOT EXISTS(SELECT 1 FROM jsonb_array_elements(binding->''sources'') admitted WHERE admitted=original))
    OR (SELECT count(DISTINCT (n->>''resourceKind'',n->>''resourceId'')) FROM jsonb_array_elements(sources) n)<>jsonb_array_length(sources)
   THEN RAISE EXCEPTION ''scope_evidence_missing'' USING ERRCODE=''22023'';END IF;
   floor_tier:=CASE WHEN sensitivity_rank(target->>''sensitivity'')>sensitivity_rank(parent->>''sensitivity'') THEN target->>''sensitivity'' ELSE parent->>''sensitivity'' END;
   teams:=ARRAY(SELECT DISTINCT value FROM jsonb_array_elements_text((parent->''compartments'')||(target->''compartments'')) value ORDER BY value);
   projects:=ARRAY(SELECT DISTINCT value::uuid FROM jsonb_array_elements_text((parent->''projectIds'')||(target->''projectIds'')) value ORDER BY value::uuid);
   -- All independently admitted tool evidence contributes to the floor, even
   -- when this command retains only a subset of the trusted accumulator.
   FOR node IN SELECT value FROM jsonb_array_elements(binding->''sources'') LOOP
    IF entity_derivation_envelope_valid(node) IS NOT TRUE OR node->>''workspaceId'' IS DISTINCT FROM w::text
     OR node->>''userId'' IS NOT NULL AND node->>''userId'' IS DISTINCT FROM actor::text
     OR jsonb_typeof(node->''resourceKind'') IS DISTINCT FROM ''string'' OR length(btrim(node->>''resourceKind'')) NOT BETWEEN 1 AND 256
     OR jsonb_typeof(node->''resourceId'') IS DISTINCT FROM ''string'' OR NOT pg_input_is_valid(node->>''resourceId'',''uuid'')
     OR jsonb_typeof(node->''version'') IS DISTINCT FROM ''string'' OR length(btrim(node->>''version'')) NOT BETWEEN 1 AND 256
    THEN RAISE EXCEPTION ''scope_visibility_incompatible'' USING ERRCODE=''22023'';END IF;
    IF sensitivity_rank(node->>''sensitivity'')>sensitivity_rank(floor_tier) THEN floor_tier:=node->>''sensitivity'';END IF;
    teams:=ARRAY(SELECT DISTINCT value FROM unnest(teams||ARRAY(SELECT jsonb_array_elements_text(node->''compartments''))) value ORDER BY value);
    projects:=ARRAY(SELECT DISTINCT value FROM unnest(projects||ARRAY(SELECT jsonb_array_elements_text(node->''projectIds'')::uuid)) value ORDER BY value);
   END LOOP;
   source_scope := jsonb_build_object(''workspaceId'',w,''userId'',target->''userId'',''assistantId'',NULL,''sensitivity'',floor_tier,''compartments'',teams,''projectIds'',projects);
   retained:=sources;edges:=''[]'';
   result:=jsonb_build_object(''scope'',source_scope,''retained'',retained);
 SELECT jsonb_agg(DISTINCT jsonb_build_object(''kind'',n->>''resourceKind'',''id'',n->>''resourceId'')) INTO seeds
 FROM jsonb_array_elements(sources) n;
 frontier:=seeds;
 WHILE jsonb_array_length(frontier)>0 LOOP
  SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.parent::text,e.child::text),''[]'') INTO batch
  FROM native_turn_privacy_edges(w,frontier) e;
  edges:=edges||batch;
  SELECT coalesce(jsonb_agg(DISTINCT e->''child''),''[]'') INTO frontier FROM jsonb_array_elements(batch) e
  WHERE NOT seeds @> jsonb_build_array(e->''child'');
  seeds:=seeds||frontier;
  IF jsonb_array_length(seeds)>4096 OR jsonb_array_length(edges)>65536 THEN
   RAISE EXCEPTION ''scope_ancestry_unavailable'' USING ERRCODE=''42501'';END IF;
 END LOOP;
 privacy:=jsonb_build_object(''nodes'',(SELECT jsonb_agg(n ORDER BY n::text) FROM jsonb_array_elements(seeds) n),
  ''edges'',(SELECT coalesce(jsonb_agg(e ORDER BY e::text),''[]'') FROM jsonb_array_elements(edges) e));
 -- The independently fresh completion pass compares all-version adjacency,
 -- including ancestors added to an older observation during publication.
 result:=result||jsonb_build_object(''privacy'',privacy);

   results:=results||jsonb_build_array(result||jsonb_build_object(''proof'',jsonb_build_object(''validUntil'',''infinity''::timestamptz)));
  END LOOP;
  RETURN results;
 END;
 END IF;
','71c81b754aee21ae5c821dfa5f8885b4b6445a5bb19000cf91887f99d242e486','{"probin":null,"procost":100,"prokind":"f","proname":"conversation_prepare_publications","prorows":0,"pronargs":3,"proconfig":["search_path=pg_catalog, public, pg_temp"],"proretset":false,"prosecdef":true,"prorettype":"3802","prosqlbody":null,"prosupport":"-","proargmodes":null,"proargnames":["w","s","commands"],"proargtypes":["2950","2950","3802"],"proisstrict":false,"proparallel":"u","protrftypes":null,"provariadic":"0","provolatile":"v","proleakproof":false,"proallargtypes":null,"proargdefaults":null,"pronargdefaults":0}'::jsonb,false)
 ) AS owners(signature,registered,before_text,after_text,body_sha,metadata,app_execute) LOOP
  SELECT * INTO STRICT original FROM pg_proc WHERE oid=to_regprocedure('public.'||edit.signature);
  IF encode(sha256(convert_to(original.prosrc,'UTF8')),'hex') IS DISTINCT FROM edit.body_sha
   OR original.proowner IS DISTINCT FROM current_user::regrole::oid OR original.pronamespace IS DISTINCT FROM 'public'::regnamespace
   OR original.prolang IS DISTINCT FROM (SELECT oid FROM pg_language WHERE lanname='plpgsql')
   OR (to_jsonb(original)-ARRAY['oid','prosrc','proacl','pronamespace','proowner','prolang']) IS DISTINCT FROM edit.metadata
   -- Historical default grants can change array order, not the grant tuples.
   -- Compare every exact ACL item without rewriting the installed ACL.
   OR (SELECT array_agg(acl ORDER BY acl::text COLLATE "C") FROM unnest(original.proacl) acl) IS DISTINCT FROM
    (SELECT array_agg(acl ORDER BY acl::text COLLATE "C") FROM unnest(
     ARRAY[makeaclitem(original.proowner,original.proowner,'EXECUTE',false)]
     ||CASE WHEN edit.app_execute THEN ARRAY[makeaclitem('app_user'::regrole::oid,original.proowner,'EXECUTE',false)] ELSE '{}'::aclitem[] END) acl)
   OR (length(original.prosrc)-length(replace(original.prosrc,edit.before_text,'')))<>length(edit.before_text)
   OR EXISTS(SELECT 1 FROM public.native_turn_contract_helpers h WHERE h.signature=edit.signature) IS DISTINCT FROM edit.registered
   OR edit.registered AND NOT EXISTS(SELECT 1 FROM public.native_turn_contract_helpers h WHERE h.signature=edit.signature
    AND h.contract IS NOT DISTINCT FROM ROW(original.oid,original.proname,original.pronamespace,original.proowner,original.prolang,original.procost,original.prorows,original.provariadic,original.prosupport,original.prokind,original.prosecdef,original.proleakproof,original.proisstrict,original.proretset,original.provolatile,original.proparallel,original.pronargs,original.pronargdefaults,original.prorettype,original.proargtypes,original.proallargtypes,original.proargmodes,original.proargnames,original.proargdefaults::text,original.protrftypes,original.prosrc,original.probin,original.prosqlbody::text,original.proconfig,original.proacl)::public.native_executable_contract_v1)
  THEN RAISE EXCEPTION 'admitted_reply_retention_predecessor_changed: %',edit.signature; END IF;
  fingerprint:=encode(sha256(convert_to(to_jsonb(original)::text,'UTF8')),'hex');
  IF EXISTS(SELECT 1 FROM pg_proc WHERE strpos(prosrc,fingerprint)>0 AND pronamespace<>pg_my_temp_schema() AND NOT pg_is_other_temp_schema(pronamespace))
   OR EXISTS(SELECT 1 FROM public.native_retained_contract_helpers h WHERE h.signature=edit.signature)
   OR EXISTS(SELECT 1 FROM public.private_session_display_contract d WHERE d.signature='public.'||edit.signature)
  THEN RAISE EXCEPTION 'admitted_reply_retention_unreviewed_consumer: %',edit.signature; END IF;
  definition:=pg_get_functiondef(original.oid);
  IF (length(definition)-length(replace(definition,original.prosrc,'')))<>length(original.prosrc)
  THEN RAISE EXCEPTION 'admitted_reply_retention_definition_changed'; END IF;
  body:=replace(original.prosrc,edit.before_text,edit.after_text);
  EXECUTE replace(definition,original.prosrc,body);
  SELECT * INTO STRICT successor FROM pg_proc WHERE oid=original.oid;
  IF to_jsonb(successor) IS DISTINCT FROM jsonb_set(to_jsonb(original),'{prosrc}',to_jsonb(body))
  THEN RAISE EXCEPTION 'admitted_reply_retention_metadata_changed'; END IF;
  IF edit.registered THEN
   UPDATE public.native_turn_contract_helpers h SET contract=ROW(successor.oid,successor.proname,successor.pronamespace,successor.proowner,successor.prolang,successor.procost,successor.prorows,successor.provariadic,successor.prosupport,successor.prokind,successor.prosecdef,successor.proleakproof,successor.proisstrict,successor.proretset,successor.provolatile,successor.proparallel,successor.pronargs,successor.pronargdefaults,successor.prorettype,successor.proargtypes,successor.proallargtypes,successor.proargmodes,successor.proargnames,successor.proargdefaults::text,successor.protrftypes,successor.prosrc,successor.probin,successor.prosqlbody::text,successor.proconfig,successor.proacl)::public.native_executable_contract_v1 WHERE h.signature=edit.signature;
  END IF;
 END LOOP;
 IF public.native_turn_contract_witness_refresh() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
 THEN RAISE EXCEPTION 'admitted_reply_retention_contract_changed'; END IF;
END $admitted_reply_retention$;
COMMIT;

BEGIN;
SET LOCAL search_path = pg_catalog, public, pg_temp;

-- The owner can elide repeated per-ID scope and ancestry admission only for
-- the inspected native implementation. Authenticate the current catalog and
-- exact participating routines at each independent boundary, falling back if
-- the installed branch changes.
DO $crm_query_kernel$
DECLARE
  selected record;
  installed pg_proc;
  pins text := '';
  binding constant text := $pattern$[(][0-9]+::oid,'[0-9a-f]{64}'::text[)]$pattern$;
BEGIN
  IF public.native_turn_helpers_current() IS NOT TRUE
    OR public.application_native_worklist_helpers_current() IS NOT TRUE THEN
    RAISE EXCEPTION 'native_crm_query_catalog_changed';
  END IF;
  FOR selected IN SELECT * FROM (VALUES
    ('application_canonical_ancestry_allowed(uuid,text,uuid,text,boolean)','98358db685eaa1f10e24abf38585a6a691ae2a8940366eb7f891a8db363ba468',true,'v'),
    ('application_canonical_ancestry_from_admitted_root(uuid,text,uuid,text,boolean,jsonb)','41a30de9247f481b68c72d0be4e2c5831c790fa922e396b5dec0b63ba8812afb',true,'v'),
    ('application_compute_field_envelope(uuid,jsonb,text,uuid,text,text,text[],integer)','50973b8ff2d29e46ac9fdc0a424b8100d50ce28d3de6964eee52bde01cda43d7',true,'v'),
    ('application_compute_field_envelope_before_module_policy(uuid,jsonb,text,uuid,text,text,text[],integer)','663ccc34b9ccac90634056f4268555f9b746b368c04813df21cd6011901dac3c',true,'v'),
    ('application_compute_field_envelope_before_query_points(uuid,jsonb,text,uuid,text,text,text[],integer)','5111aa6e6bf60cb0f7f64b5161bf230f3463e7160c2b1584d1e9f59c0e70bde0',true,'v'),
    ('application_compute_field_envelope_before_session_eval(uuid,jsonb,text,uuid,text,text,text[],integer)','96caaec1306351ae65ce2f5e20e518bf4ad17638518ee5e573eb5796225d6368',true,'v'),
    ('application_current_field_snapshot(uuid,uuid)','06f3bd17edf6103a9d2014856a9abff19dba216614e6ce17cb13cd1705355403',true,'v'),
    ('application_current_native_field_policy(uuid,jsonb,text,uuid)','4ffa6ea161da2faaf83088c79660fb3882ef03e78c80ccfecd4612b9188feac0',true,'v'),
    ('application_field_digest(jsonb)','e02b7a718d6279a47a7b9c1d5ad697702ed05cdc8467882329f89b80c6b9966b',false,'i'),
    ('application_field_projection_state(uuid,jsonb,text,uuid,text,text,text[])','ca815aca3f27763c0dd0bf0110923ff37b13db40658ee0f9fb043b968e56700b',true,'v'),
    ('application_field_projection_state_before_crm_configuration(uuid,jsonb,text,uuid,text,text,text[])','b48bf7e97231fea2350cc40dbbe267d323f7b1db1863205b9f3f851ff9a2ee51',true,'v'),
    ('application_field_projection_state_before_crm_history(uuid,jsonb,text,uuid,text,text,text[])','447d7afcec40918ea73509e883c75d78d9b75e832cd88409b1b8350bc777abfb',true,'v'),
    ('application_field_projection_state_before_feedback_outcome(uuid,jsonb,text,uuid,text,text,text[])','8f5fded336342f24687b4dbd5f96020d0b5dfb86d645ae33346337eae6506f8c',true,'v'),
    ('application_field_projection_state_before_knowledge(uuid,jsonb,text,uuid,text,text,text[])','69e5e48ac75da956e7b8cda62bdf402c19d85e1cd60e9fc0871663819c349b2e',true,'v'),
    ('application_field_projection_state_before_knowledge_source(uuid,jsonb,text,uuid,text,text,text[])','00603de8dc4da9934d68919df81f19d2ba8188703f706f8005cfa08aab56dfd2',true,'v'),
    ('application_field_projection_state_before_knowledge_versions(uuid,jsonb,text,uuid,text,text,text[])','c60034503fe48413efa46bc870cd463eb113e1faae2ae3a38a134dfe3900fe25',true,'v'),
    ('application_field_projection_state_before_memory_history(uuid,jsonb,text,uuid,text,text,text[])','cce6c6fb71adc777de6b9ad283e653afe2167a0aec4dd8186f473dda0aa26d7a',true,'v'),
    ('application_field_projection_state_before_memory_query(uuid,jsonb,text,uuid,text,text,text[])','670fc5874fbdc599f1f61839d27804b08edbdc569a796e9a6933a5a20f260f9a',true,'v'),
    ('application_field_projection_state_before_module_policy(uuid,jsonb,text,uuid,text,text,text[])','2c3e5c498b4dab723023a9e48001dfb22e3553ea331c67181526f7efb23d8c01',true,'v'),
    ('application_field_projection_state_before_participants(uuid,jsonb,text,uuid,text,text,text[])','7a45fb50b0c76b842505040cf487d246efedd431b14bec02ba97de79e3963640',true,'v'),
    ('application_field_projection_state_before_query_fields(uuid,jsonb,text,uuid,text,text,text[])','beea8546064ce3a5188b1d44256fc95c932c357974f510eb252dd296d0042da9',true,'v'),
    ('application_field_projection_state_before_session_queries(uuid,jsonb,text,uuid,text,text,text[])','7e086ec57c83f13d85853d4f4555928dc5e0ed0b7dc049de3533647ae73734b2',true,'v'),
    ('application_field_projection_state_before_task_history(uuid,jsonb,text,uuid,text,text,text[])','4ad6d7e98858ccd5bdd789bec7b80636b4f11ce9186a131f2dd6f9e73bd2674a',true,'v'),
    ('application_field_projection_state_before_task_references(uuid,jsonb,text,uuid,text,text,text[])','328eaf163486f50464da3c7c431e94ac409311aa6f8e28ea66b0995efaefb0e9',true,'v'),
    ('application_field_reference_admitted(uuid,jsonb)','d2031353650c4c0c09e0eea00d006bb220f14e22541788b067a5b7c2ef418fe5',true,'v'),
    ('application_field_reference_admitted_before_native_commands(uuid,jsonb)','038d9887555b5115e8f561139f14f4ae1955de9a092aa2218d073298ce1cd804',true,'v'),
    ('application_field_references(uuid,jsonb,text,jsonb)','405b1e065b8bdb3d727ca032c5cbd094510452cb047c90502ce6478abfde0441',true,'v'),
    ('application_field_references_before_native_vocabulary(uuid,jsonb,text,jsonb)','8e2edc6f5c93a178c039488a835b376870e18b5235f25d16d1a90b71b5b8efe0',true,'v'),
    ('application_field_resource_uuid(text)','de0eb792a09c132c8133a2a026c204c3deb59ea430fe4c74a043d2102f9337ce',false,'i'),
    ('application_generic_query_catalog_policy(uuid,jsonb,text)','2e943a3e36a6f70302cdd868a8dfcd789bd41df51450ac65a570873bf2c1c663',true,'v'),
    ('application_materialize_field_envelope(uuid,jsonb,integer)','6b4340ea9aa09be4512d8259bd1055c40d6986f8cb5e6319c3d1341cf5a989d5',true,'v'),
    ('application_native_crm_attributes_complete(uuid,uuid)','1ad38e6772ca43e6d85993fde7e00c1c462793da1a78686d9817bd91e8633c47',true,'v'),
    ('application_native_entity_values(text,jsonb)','bdecedc7e54f71bc6b05f4cb37adc3162fcfa996a908ba97e60eef082bd58c5a',false,'i'),
    ('application_native_entity_values(text,jsonb,text[])','5e8f2b97b26e6ea9e08ea4d3b1736e16b5a677a04574a3014860c8d444095692',false,'i'),
    ('application_native_entity_values_before_completion(text,jsonb)','02da81a4cc1cf1b4c54859991d79e279ff9bd6815a1adefac8fc1c79fbaac4e3',false,'i'),
    ('application_native_entity_values_before_self_profile(text,jsonb)','95af79b187756ad35650232f374b2f575e1531c1775c8cf1e184c7acef9fe315',false,'i'),
    ('application_native_field_contract_for(uuid,jsonb,text,text)','3cb218f343642f0a488d9d068b2f7d0ce60684a9b7562499b6e433c4a35d8348',true,'v'),
    ('application_native_query_context(uuid,text)','569832d5190fd712a9a3e687d916da943027b1296fcd1a98cce1be785855fa82',true,'v'),
    ('application_native_query_context_before_data_ceiling(uuid,text)','c7556bd031c50af21b7972e29d4d37ae329555a53b1f2d4abc6b9191a646c83c',true,'v'),
    ('application_native_query_context_before_public_share(uuid,text)','51c728e1238ab0912fb37782b7103a812f393d43445d33a205711b186e1a07c9',true,'v'),
    ('application_native_query_context_before_relations(uuid,text)','42b1d1b7900984da3b64137a3ccc79c32edad079ade36a25aa02b8bcd09f558f',true,'v'),
    ('application_native_query_field_metadata(uuid,text,text[])','1395b9de72cd0e23f09df0524f78861f641eb1a9268bc56551b306301f491b73',true,'s'),
    ('application_reader_envelope_visible(uuid,jsonb)','f90756d72a86d2339017ee415b5ca0431bc7c96cbda5d5f621d56117303c6c13',true,'v'),
    ('application_recorded_field_state(uuid,uuid,text,integer)','a01be6527077e604a3abdee00b42a368d314d438b64756da3a2a8a9c7c522b26',true,'v'),
    ('application_recorded_field_state_before_record_ancestry(uuid,uuid,text,integer)','5229402d0ab6ce285d05f74ba1383922e73fd21cc8ca8debe264b4276b4d14d4',true,'v'),
    ('application_recorded_field_state_before_session_eval(uuid,uuid,text,integer)','f0b7e225262876625f4498a9e3857c9e14e7f8b8505a02b9c4042ef3c68f23be',true,'v'),
    ('application_scope_source_edges_before_knowledge_versions(uuid,text,uuid,text)','23d72c938e15ccb1877e6deabc9b75cd44c92f2539b0afd1c0456517086d6a03',true,'v'),
    ('knowledge_version_source_edges(uuid,text,uuid,text)','f4deb0d7b7ef41db5dc1d2fedabcef545c836b9f8a78f48d55a2c7413e62f1cf',true,'v'),
    ('observe_application_field_projection(uuid,jsonb,text,uuid,text,text,text,text[])','e98b2198a8793a57c982fa992f92cdd5dec0232b93de28d5b9b49cb4b061e1f5',true,'v'),
    ('read_native_application_record(uuid,text,uuid,text[])','e2b3c12a3bd06efdd1db83b414a5e640e0b3d402a64c9f267c4e39a61b928dd9',true,'v'),
    ('read_native_application_record_before_task_identity(uuid,text,uuid,text[])','5224f4850bb6c7446d1a07ad9f9397584c43360516cc9ccc49bbf880f724aa4c',true,'v'),
    ('read_scope_source(uuid,text,uuid)','964be13e8633f714a9df7828421c0d6b1dde0aaff78d3da22b08416d9e6d7aa0',true,'v'),
    ('read_scope_source_before_application_fields(uuid,text,uuid)','668325bf1536c633ddaf44c0c551c4c5aebd06c503a36c8ea11b645db2fcc7a8',true,'v'),
    ('read_scope_source_before_browser_profile(uuid,text,uuid)','f2f759fcd752c85b6b699292a7d3e0d131eb104e08ff92534fcc31ece601b793',true,'v'),
    ('read_scope_source_before_browser_session(uuid,text,uuid)','26e5d49fedaa442e4b40ff972e0004c243a745e232d7db9d580626f666b644da',true,'v'),
    ('read_scope_source_before_external(uuid,text,uuid)','4dba5526338521c4aaf4199c01be4ab525548fc034f06e8ee962f6098f51ff55',true,'v'),
    ('read_scope_source_before_knowledge_binding(uuid,text,uuid)','13c571f80b2b284cdae154704b6f91c64972a537d0b4846ae2b1939d2e46b82d',true,'v'),
    ('read_scope_source_before_page(uuid,text,uuid)','49b18adb64353eee77d2b54f14c10c0b25558fd500103c1cb1ee41a03473ab80',true,'v'),
    ('read_scope_source_before_persistent_context(uuid,text,uuid)','98938b6884001253442193cb62258afd99fad56ce83409e9466c33dfb923b0e3',true,'v'),
    ('read_scope_source_before_routines(uuid,text,uuid)','b6f4894794b69b1a00715d1e6f20dcd11fdf984ad680f4dfe3ff1b0ebf1081d3',true,'v'),
    ('read_scope_source_before_workflow_run(uuid,text,uuid)','165433106a00f6f13935e703c48de3bfa602549fbbb4f7b18a4ad4fc5b7f64d8',true,'v'),
    ('scope_review_state_held(text,uuid)','641bcd51d90f2d04beba35a2a0845008fe4900ef8bc2f4eea56330d058e5aca6',true,'s'),
    ('scope_source_ancestors(uuid,text,uuid)','cabe0f65f8e31b0123ebe2328d72f314ee1b82795cfa5cf66deb57c792384282',true,'v'),
    ('scope_source_ancestors_before_browser_profile(uuid,text,uuid)','79b5f0ef4c88e53b39120e5049b6af19150208b9506b2343318eca5aa281ac7a',true,'v'),
    ('scope_source_ancestors_before_browser_session(uuid,text,uuid)','c5a684292738319265321ce21b76ea01ba775eb216af66ae992c190d39eedc5c',true,'v'),
    ('scope_source_ancestors_before_workflow_run(uuid,text,uuid)','36bdb461a66fb00b81a5f0f6672b48dcc150858328b035b1ba1da0c3ed3715c8',true,'v'),
    ('scope_source_table(text)','adc507baa12e1e269887ce7734b66abfce202cb44baf64aea866f2ff82343984',false,'i'),
    ('scope_source_table_before_knowledge_versions(text)','50b1e162e95c2cb9e01300d2ed70041cf89350004e11476352463eeba1e9d3d6',false,'i'),
    ('scope_source_table_before_media(text)','93ff1be795bfbee59a38c43da3425018072c18007fe39e99ecd4d7e8731eba15',false,'i'),
    ('scope_source_table_before_persistent_context(text)','77ae7215cf985148bc013cd5afd14cac03776580e347bf548c67b6d1ca7f40da',false,'i')
  ) kernel(signature, body, secdef, volatility) LOOP
    SELECT * INTO STRICT installed FROM pg_proc WHERE oid=to_regprocedure('public.'||selected.signature);
    IF installed.proowner<>current_user::regrole::oid OR installed.prosecdef<>selected.secdef
      OR installed.provolatile::text<>selected.volatility
      OR encode(sha256(convert_to(regexp_replace(installed.prosrc,binding,
        format('(0::oid,%L::text)',repeat('0',64)),'g'),'UTF8')),'hex')<>selected.body THEN
      RAISE EXCEPTION 'native_crm_query_kernel_changed: %',selected.signature;
    END IF;
    pins:=concat_ws(',',nullif(pins,''),format('(%s::oid,%L::text)',
      installed.oid,encode(sha256(convert_to(to_jsonb(installed)::text,'UTF8')),'hex')));
  END LOOP;

  EXECUTE format($definition$
    CREATE FUNCTION public.application_native_crm_query_kernel_current() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $body$
      SELECT public.application_native_worklist_helpers_current() IS TRUE AND (
        SELECT count(*)=70 AND bool_and(pin.fingerprint=encode(sha256(convert_to(to_jsonb(routine)::text,'UTF8')),'hex'))
        FROM (VALUES %s) pin(oid,fingerprint)
        JOIN pg_catalog.pg_proc routine USING (oid)
      )
    $body$
  $definition$,pins);
END $crm_query_kernel$;
REVOKE ALL ON FUNCTION public.application_native_crm_query_kernel_current() FROM PUBLIC;

-- Ordinary CRM query domain candidates without per-row projection work.
-- Unproven source layouts and scopes are evaluated by the full native owner.
CREATE FUNCTION public.application_native_crm_query_basis(w uuid, p_type text, formula jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  unrestricted constant jsonb := '{"ids":null,"ownerId":null,"relationships":[],"empty":false}';
  native_origin constant jsonb := '{"kind":"native","moduleKey":"native"}';
  result jsonb;
BEGIN
  IF public.application_native_crm_query_kernel_current() IS NOT TRUE
    OR p_type NOT IN ('company','person')
    OR nullif(current_setting('app.current_user_id', true), '') IS NULL
    OR nullif(current_setting('app.agent_workspace_id', true), '') IS DISTINCT FROM w::text
    OR nullif(current_setting('app.application_id', true), '') IS NOT NULL
    OR nullif(current_setting('app.public_share_root', true), '') IS NOT NULL
    OR coalesce(nullif(current_setting('app.native_query_data_ceilings', true), ''), '[]')::jsonb <> '[]'::jsonb
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(formula->'clauses') clause
      WHERE clause->'selector' IS DISTINCT FROM unrestricted
    )
    OR EXISTS (
      SELECT 1 FROM public.application_native_resource_owners owner
      WHERE owner.workspace_id = w AND owner.origin = native_origin AND owner.resource_type = p_type
    )
  THEN
    RETURN NULL;
  END IF;

  -- The prior owner locks all enumerated records in ID order. Preflight without
  -- locks so unsupported work remains on exactly that existing lock path.
  IF EXISTS (
    SELECT 1 FROM (
      SELECT e.* FROM public.entities e WHERE e.workspace_id=w AND e.kind=p_type ORDER BY e.id LIMIT 4097
    ) e
    WHERE e.user_id IS NOT NULL OR e.assistant_id IS NOT NULL OR e.scope_held
      OR e.valid_to IS NOT NULL OR e.retracted_at IS NOT NULL
      OR public.scope_review_state_held('entity',e.id)
      OR EXISTS (SELECT 1 FROM public.scope_derivations d
        WHERE d.workspace_id=w AND d.resource_kind='entity' AND d.resource_id=e.id)
      OR EXISTS (SELECT 1 FROM public.entities old WHERE old.workspace_id=w AND old.superseded_by=e.id)
  ) OR EXISTS (
    SELECT 1 FROM public.entities e WHERE e.workspace_id=w AND e.kind=p_type OFFSET 4096 LIMIT 1
  ) THEN
    RETURN NULL;
  END IF;

  WITH records AS MATERIALIZED (
    SELECT e.id, e.scope_version, e.user_id, e.assistant_id, e.sensitivity, e.compartments, e.project_ids,
      e.scope_held, e.valid_to, e.retracted_at
    FROM public.entities e
    WHERE e.workspace_id = w AND e.kind = p_type
    ORDER BY e.id LIMIT 4097
    FOR SHARE
  ), unsupported AS MATERIALIZED (
    SELECT (SELECT count(*) FROM records) > 4096
      OR EXISTS (
        SELECT 1 FROM records e
        WHERE e.user_id IS NOT NULL OR e.assistant_id IS NOT NULL OR e.scope_held
          OR e.valid_to IS NOT NULL OR e.retracted_at IS NOT NULL
          OR public.scope_review_state_held('entity', e.id)
          OR EXISTS (
            SELECT 1 FROM public.scope_derivations d
            WHERE d.workspace_id = w AND d.resource_kind = 'entity' AND d.resource_id = e.id
          )
          OR EXISTS (
            SELECT 1 FROM public.entities old
            WHERE old.workspace_id = w AND old.superseded_by = e.id
          )
      ) AS value
  ), points AS MATERIALIZED (
    SELECT e.*, jsonb_build_object('workspaceId', w, 'userId', NULL, 'assistantId', NULL,
      'sensitivity', e.sensitivity, 'compartments', e.compartments, 'projectIds', e.project_ids) AS envelope
    FROM records e CROSS JOIN unsupported u WHERE NOT u.value
  ), representatives AS MATERIALIZED (
    SELECT DISTINCT ON (p.envelope) p.id, p.scope_version, p.envelope
    FROM points p
    ORDER BY p.envelope, p.id
  ), matching AS MATERIALIZED (
    SELECT r.* FROM representatives r
    WHERE EXISTS (
      SELECT 1 FROM jsonb_array_elements(formula->'clauses') clause
      WHERE public.application_query_scope_admits_point(clause->'scope', r.envelope) IS TRUE
    )
  ), current_scopes AS MATERIALIZED (
    SELECT m.*, public.read_admitted_native_scope_snapshot(w, 'entity', m.id) AS snapshot
    FROM matching m
  ), verified AS MATERIALIZED (
    SELECT c.envelope,
      c.snapshot->>'held' = 'false' AND c.snapshot->>'version' = c.scope_version::text
      AND c.snapshot->>'validTo' IS NULL AND c.snapshot->>'retractedAt' IS NULL
      AND c.envelope <@ c.snapshot AS current
    FROM current_scopes c
  )
  SELECT CASE WHEN NOT u.value AND NOT EXISTS (SELECT 1 FROM verified v WHERE v.current IS NOT TRUE)
    THEN (SELECT coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'version', p.scope_version::text) ORDER BY p.id), '[]')
          FROM points p JOIN verified v USING (envelope))
    END
  INTO result
  FROM unsupported u;

  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.application_native_crm_query_basis(uuid,text,jsonb) FROM PUBLIC;

DO $attach_company_basis$
DECLARE
  original record;
  before constant text := ' FOR row_value IN SELECT e.id,e.created_by_user_id,e.id AS logical_id FROM entities e';
  shortcut constant text := $source$
 IF p_type IN('company','person') THEN
  result:=public.application_native_crm_query_basis(w,p_type,formula);
  IF result IS NOT NULL THEN RETURN result; END IF;
  result:='[]';
 END IF;
$source$;
BEGIN
  SELECT pg_get_functiondef(p.oid) AS definition, p.prosrc AS body, p.prosecdef AS security_definer,
    p.proowner AS owner
  INTO STRICT original FROM pg_proc p
  WHERE p.oid='public.application_native_query_refs(uuid,text,jsonb,jsonb,jsonb)'::regprocedure;
  IF NOT original.security_definer OR original.owner<>current_user::regrole::oid
    OR cardinality(string_to_array(original.body,before))<>2 THEN
    RAISE EXCEPTION 'native_company_query_refs_changed';
  END IF;
  EXECUTE replace(original.definition,before,shortcut||before);
END $attach_company_basis$;


-- [COMP:api/application-field-evidence] Private setwise native CRM field observations.
CREATE FUNCTION public.application_native_crm_query_leaves(w uuid, p_type text, candidates jsonb, p_fields text[], p_materialize boolean, p_selection text DEFAULT 'query')
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 native_origin constant jsonb:='{"kind":"native","moduleKey":"native"}';
 source_selection constant text:=p_selection;
 leaf_metadata jsonb;
 builtin_identity text;
 policy_digest text;
 context jsonb;
 leaves jsonb;
BEGIN
 IF public.application_native_crm_query_kernel_current() IS NOT TRUE
  OR jsonb_typeof(candidates) IS DISTINCT FROM 'array' OR jsonb_array_length(candidates)>4096
  OR p_type IS NULL OR p_type NOT IN('company','person')
  OR p_fields IS NULL
  OR NOT p_fields<@(CASE p_type WHEN 'company' THEN ARRAY['domain','name'] ELSE ARRAY['companyId','email','name','phone'] END)
  OR p_fields IS DISTINCT FROM ARRAY(SELECT DISTINCT key FROM unnest(p_fields) key ORDER BY key)
  OR p_selection IS NULL OR p_selection NOT IN('query','identity','read')
  OR p_selection='identity' AND (p_type<>'company' OR cardinality(p_fields)<>0)
  OR p_selection='read' AND (p_type<>'company' OR p_fields<>ARRAY['domain','name'])
  OR p_materialize IS NULL
  OR nullif(current_setting('app.application_id',true),'') IS NOT NULL
  OR nullif(current_setting('app.public_share_root',true),'') IS NOT NULL
  OR coalesce(nullif(current_setting('app.native_query_data_ceilings',true),''),'[]')::jsonb<>'[]'::jsonb
  OR nullif(current_setting('app.agent_workspace_id',true),'') IS DISTINCT FROM w::text
  OR EXISTS(SELECT 1 FROM application_native_resource_owners o
   WHERE o.workspace_id=w AND o.origin=native_origin AND o.resource_type=p_type) THEN RETURN NULL; END IF;
 context:=application_native_query_context(w,p_type);
 IF context#>>'{policy,nativeDefault}' IS DISTINCT FROM 'true'
  OR NOT coalesce(to_jsonb(p_fields)<@(context->'read'),false) THEN RETURN NULL; END IF;
 leaf_metadata:=application_native_query_field_metadata(w,p_type,p_fields);
 IF leaf_metadata IS NULL THEN RETURN NULL; END IF;
 builtin_identity:=application_field_digest(jsonb_build_object('origin',native_origin,'type',p_type,'fields',leaf_metadata));
 policy_digest:=application_field_digest(leaf_metadata);

 -- The caller supplies the exact domain/version cohort or an exact page of that
 -- cohort. Verify its native row admission and lock each live source before
 -- evaluating values. Rows sharing an envelope have the same current primitive
 -- scope checks within this built-in, lineage-free branch.
 WITH requested AS MATERIALIZED (
  SELECT (j.value->>'id')::uuid AS id,j.value->>'version' AS version,j.ordinality
  FROM jsonb_array_elements(candidates) WITH ORDINALITY j
 ), locked AS MATERIALIZED (
  SELECT e AS entity,q.version,q.ordinality,
   jsonb_build_object('workspaceId',w,'userId',e.user_id,'assistantId',e.assistant_id,
    'sensitivity',e.sensitivity,'compartments',e.compartments,'projectIds',e.project_ids) AS scope
  FROM requested q JOIN entities e ON e.workspace_id=w AND e.kind=p_type AND e.id=q.id AND e.scope_version::text=q.version
  WHERE e.user_id IS NULL AND e.assistant_id IS NULL AND NOT e.scope_held AND e.valid_to IS NULL AND e.retracted_at IS NULL
   AND NOT scope_review_state_held('entity',e.id)
   AND NOT EXISTS(SELECT 1 FROM scope_derivations d
    WHERE d.workspace_id=w AND d.resource_kind='entity' AND d.resource_id=e.id)
   AND NOT EXISTS(SELECT 1 FROM entities prior WHERE prior.workspace_id=w AND prior.superseded_by=e.id)
  ORDER BY e.id FOR SHARE OF e
 ), representatives AS MATERIALIZED (
  SELECT DISTINCT ON (l.scope) (l.entity).id AS id,l.scope FROM locked l ORDER BY l.scope,(l.entity).id
 ), verified_scopes AS MATERIALIZED (
  SELECT r.scope,read_admitted_native_scope_snapshot(w,'entity',r.id) AS admitted
  FROM representatives r
 ), authorized AS MATERIALIZED (
  SELECT check_scope.scope FROM verified_scopes check_scope
  WHERE check_scope.admitted->>'held'='false' AND check_scope.admitted->>'validTo' IS NULL
   AND check_scope.admitted->>'retractedAt' IS NULL
   AND check_scope.admitted-ARRAY['held','validTo','retractedAt','version','causalEntityId']=check_scope.scope
 ), identified AS MATERIALIZED (
  SELECT l.*,
   application_field_digest(jsonb_build_object('workspaceId',w,'origin',native_origin,'typeKey',p_type,'id',(l.entity).id,
    'selection',source_selection,'selectedVersion',NULL,'fields',p_fields,'fieldIdentity',builtin_identity)) AS identity
  FROM locked l JOIN authorized a USING(scope)
 ), resources AS MATERIALIZED (
  SELECT i.*,application_field_resource_uuid(i.identity) AS field_resource FROM identified i
 ), selected_values AS MATERIALIZED (
  SELECT r.*, application_native_entity_values(p_type,to_jsonb(r.entity),p_fields) AS data
  FROM resources r
  WHERE NOT scope_review_state_held('application_field',r.field_resource)
   AND NOT EXISTS(SELECT 1 FROM scope_derivations d
    WHERE d.workspace_id=w AND d.resource_kind='application_field' AND d.resource_id=r.field_resource)
 ), relation_cells AS MATERIALIZED (
  -- The built-in field dictionary can produce only a company identity child.
  -- Use the canonical reference decoder and owner checks for each distinct
  -- related company before a contact predicate consumes any company ID.
  SELECT DISTINCT v.data->'companyId' AS cell FROM selected_values v
  WHERE v.data->'companyId'<>'null'::jsonb
 ), valid_refs AS MATERIALIZED (
  SELECT relation.cell,
   CASE WHEN jsonb_typeof(relation.cell)='string'
    AND relation.cell#>>'{}' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    THEN application_field_references(w,native_origin,'person',jsonb_build_object('companyId',relation.cell)) END AS refs
  FROM relation_cells relation
 ), company_ids AS MATERIALIZED (
  SELECT DISTINCT (r.refs#>>'{0,id}')::uuid AS id FROM valid_refs r
  WHERE r.refs=jsonb_build_array(jsonb_build_object('origin',native_origin,'typeKey','company',
    'id',(r.refs#>>'{0,id}')::uuid,'fields','[]'::jsonb))
 ), company_basis AS MATERIALIZED (
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'version',scope_version::text) ORDER BY id),'[]'::jsonb) AS parents
  FROM company_ids c JOIN entities e USING(id) WHERE e.workspace_id=w AND e.kind='company'
 ), company_identity AS MATERIALIZED (
  -- A company identity leaf has no outgoing fields. It uses the same scoped
  -- primitive owner and original immutable identity capture as a point
  -- reference, with a bounded set of distinct inputs rather than nested walks.
  SELECT application_native_crm_query_leaves(w,'company',b.parents,'{}',p_materialize,'identity') AS leaves
  FROM company_basis b WHERE jsonb_array_length(b.parents)>0
   AND jsonb_array_length(b.parents)=(SELECT count(*) FROM company_ids)
   AND (SELECT count(*) FROM selected_values)=jsonb_array_length(candidates)
   AND NOT EXISTS(SELECT 1 FROM valid_refs r
    WHERE r.refs IS DISTINCT FROM jsonb_build_array(jsonb_build_object('origin',native_origin,
      'typeKey','company','id',(r.refs#>>'{0,id}')::uuid,'fields','[]'::jsonb)))
 ), company_leaves AS MATERIALIZED (
  SELECT c.id,c.sources->0 AS evidence FROM company_identity b
  CROSS JOIN LATERAL jsonb_to_recordset(b.leaves) c(id uuid,sources jsonb)
 ), captured_sources AS MATERIALIZED (
  SELECT v.*, CASE WHEN c.evidence IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(c.evidence) END AS sources
  FROM selected_values v LEFT JOIN valid_refs r ON r.cell=v.data->'companyId'
  LEFT JOIN company_leaves c ON c.id=(r.refs#>>'{0,id}')::uuid
  WHERE v.data->'companyId' IS NULL OR v.data->'companyId'='null'::jsonb OR c.evidence IS NOT NULL
 ), versions AS MATERIALIZED (
  SELECT v.*,application_field_digest(jsonb_build_object('resourceId',v.field_resource,'recordVersion',v.version,
   'sourceVersion',v.version,'policyVersion',policy_digest,'scope',v.scope,'sources',v.sources)) AS field_version
  FROM captured_sources v
 )
 SELECT CASE WHEN count(*)=jsonb_array_length(candidates) AND count(*)=count(DISTINCT (v.entity).id)
  THEN coalesce(jsonb_agg(jsonb_build_object('id',(v.entity).id,
   'data',v.data,'record_version',v.version,'owner_id',(v.entity).created_by_user_id,
   'legacy_attributes_complete',application_native_crm_attributes_complete(w,(v.entity).id),
   'policy_version',policy_digest,'field_id',v.field_resource,'field_identity',builtin_identity,'identity',v.identity,
   'field_version',v.field_version,'scope',v.scope,'sources',v.sources) ORDER BY v.ordinality),'[]'::jsonb) END
 INTO leaves FROM versions v;
 IF leaves IS NULL THEN RETURN NULL; END IF;

 IF p_materialize THEN
  -- Persist the exact same logical resources, selected field observations and
  -- child edges as point capture. The inserts contain no business values.
  INSERT INTO application_field_resources(id,workspace_id,origin,type_key,resource_id,selection,selected_version,fields,field_identity,identity)
  SELECT l.field_id,w,native_origin,p_type,l.id,source_selection,NULL,p_fields,builtin_identity,l.identity
  FROM jsonb_to_recordset(leaves) l(field_id uuid,id uuid,identity text) ORDER BY l.field_id
  ON CONFLICT DO NOTHING;
  INSERT INTO application_field_observations(workspace_id,resource_id,version,record_version,policy_version,source_kind,
   source_id,source_version,source_scope,owner_id)
  SELECT w,l.field_id,l.field_version,l.record_version,policy_digest,'entity',l.id,l.record_version,l.scope,l.owner_id
  FROM jsonb_to_recordset(leaves) l(field_id uuid,field_version text,id uuid,record_version text,scope jsonb,owner_id uuid)
  ORDER BY l.field_id ON CONFLICT DO NOTHING;
  INSERT INTO application_field_observation_sources(workspace_id,resource_id,version,source_kind,source_id,source_version)
  SELECT w,l.field_id,l.field_version,source.value->>'resourceKind',
   (source.value->>'resourceId')::uuid, source.value->>'version'
  FROM jsonb_to_recordset(leaves) l(field_id uuid,field_version text,sources jsonb)
  CROSS JOIN LATERAL jsonb_array_elements(l.sources) source
  ORDER BY l.field_id,source.value->>'resourceId' ON CONFLICT DO NOTHING;
 END IF;
 IF EXISTS(SELECT 1 FROM jsonb_to_recordset(leaves) l(field_id uuid,field_version text,id uuid,record_version text,
   identity text,scope jsonb,owner_id uuid,sources jsonb)
  LEFT JOIN application_field_resources r ON r.workspace_id=w AND r.id=l.field_id
  LEFT JOIN application_field_observations o ON o.workspace_id=w AND o.resource_id=l.field_id AND o.version=l.field_version
  WHERE (r.origin,r.type_key,r.resource_id,r.selection,r.selected_version,r.fields,r.field_identity,r.identity)
    IS DISTINCT FROM (native_origin,p_type,l.id,source_selection,NULL::text,p_fields,builtin_identity,l.identity)
   OR (o.record_version,o.policy_version,o.source_kind,o.source_id,o.source_version,o.source_scope,o.owner_id)
    IS DISTINCT FROM (l.record_version,policy_digest,'entity'::text,l.id,l.record_version,l.scope,l.owner_id)
   OR (SELECT coalesce(jsonb_agg(jsonb_build_array(s.source_kind,s.source_id,s.source_version) ORDER BY s.source_id),'[]'::jsonb)
    FROM application_field_observation_sources s WHERE s.workspace_id=w AND s.resource_id=l.field_id AND s.version=l.field_version)
    IS DISTINCT FROM (SELECT coalesce(jsonb_agg(jsonb_build_array(source.value->>'resourceKind',
     source.value->>'resourceId',source.value->>'version') ORDER BY source.value->>'resourceId'),'[]'::jsonb)
    FROM jsonb_array_elements(l.sources) source)) THEN
  IF NOT p_materialize THEN RETURN NULL; END IF;
  RAISE EXCEPTION 'scope_evidence_immutable' USING ERRCODE='22023';
 END IF;
 RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object('id',l.value->'id','data',l.value->'data',
    'record_version',l.value->'record_version','policy_version',l.value->'policy_version',
    'sources',jsonb_build_array(l.value->'scope'||jsonb_build_object('resourceKind','application_field',
      'resourceId',l.value->'field_id','version',l.value->'field_version'))||(l.value->'sources'),
    'value_encodings','{}'::jsonb,'logical_id',NULL,'legacy_attributes_complete',l.value->'legacy_attributes_complete')
    ORDER BY l.ordinality),'[]'::jsonb)
  FROM jsonb_array_elements(leaves) WITH ORDINALITY l);
END $$;
REVOKE ALL ON FUNCTION public.application_native_crm_query_leaves(uuid,text,jsonb,text[],boolean,text) FROM PUBLIC;

-- [COMP:api/application-records] Keep the original domain/field admission and
-- use the setwise observer only after the existing immutable cohort is admitted.
DO $company_query_ports$
DECLARE
  candidates constant regprocedure := 'public.read_native_application_query_candidates_before_selected_encodi(uuid,text,text[],uuid,text)'::regprocedure;
  selected constant regprocedure := 'public.read_native_application_query_records(uuid,text,uuid[],text[],text[],uuid,text)'::regprocedure;
  active regprocedure;
  definition text;
  marker text;
  replacement text;
BEGIN
  FOREACH active IN ARRAY ARRAY[candidates, selected] LOOP
    definition := pg_get_functiondef(active);
    marker := 'DECLARE frozen application_query_domains;';
    IF cardinality(string_to_array(definition, marker)) <> 2 THEN
      RAISE EXCEPTION 'native_company_query_port_changed';
    END IF;
    definition := replace(definition, marker, marker || ' leaves jsonb; points jsonb;');
    IF active = candidates THEN
      marker := ' FOR candidate IN SELECT value FROM jsonb_array_elements(frozen.domain->''candidates'') LOOP';
      replacement := $body$
 IF p_type IN('company','person') THEN
  leaves:=public.application_native_crm_query_leaves(w,p_type,frozen.domain->'candidates',p_fields,true);
  IF leaves IS NOT NULL THEN
   RETURN QUERY SELECT captured.id,captured.data,captured.record_version,captured.sources,captured.policy_version
   FROM jsonb_to_recordset(leaves) captured(id uuid,data jsonb,record_version text,sources jsonb,policy_version text);
   RETURN;
  END IF;
 END IF;
$body$;
    ELSE
      marker := ' FOR candidate IN SELECT * FROM unnest(p_ids,p_versions) records(record_id,version) LOOP';
      replacement := $body$
 IF p_type IN('company','person') THEN
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',point.id,'version',point.version) ORDER BY point.position),'[]')
    INTO points FROM unnest(p_ids,p_versions) WITH ORDINALITY point(id,version,position);
  IF NOT frozen.domain->'candidates' @> points THEN
   RAISE EXCEPTION 'query_domain_unavailable' USING ERRCODE='42501';
  END IF;
  leaves:=public.application_native_crm_query_leaves(w,p_type,points,p_fields,true);
  IF leaves IS NOT NULL THEN
   RETURN QUERY SELECT captured.id,captured.data,captured.sources,captured.policy_version
   FROM jsonb_to_recordset(leaves) captured(id uuid,data jsonb,sources jsonb,policy_version text);
   RETURN;
  END IF;
 END IF;
$body$;
    END IF;
    IF cardinality(string_to_array(definition, marker)) <> 2 THEN
      RAISE EXCEPTION 'native_company_query_port_changed';
    END IF;
    EXECUTE replace(definition, marker, replacement || marker);
  END LOOP;
END $company_query_ports$;

-- [COMP:api/application-field-evidence] Recheck original point observation
-- IDs, versions and scope against the live owner on the final evidence boundary.
CREATE FUNCTION public.application_native_crm_query_field_snapshots(w uuid, ids uuid[], versions text[])
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  native_origin constant jsonb := '{"kind":"native","moduleKey":"native"}';
  requested jsonb;
  group_row record;
  observed jsonb;
  checks jsonb := '[]';
  actor uuid := nullif(current_setting('app.current_user_id',true),'')::uuid;
  acting uuid := nullif(current_setting('app.v2_assistant_id',true),'')::uuid;
  epoch jsonb;
BEGIN
  IF ids IS NULL OR versions IS NULL OR cardinality(ids) NOT BETWEEN 1 AND 4096
    OR cardinality(ids) <> cardinality(versions) OR array_position(ids,NULL) IS NOT NULL
    OR array_position(versions,NULL) IS NOT NULL OR array_ndims(ids)<>1 OR array_ndims(versions)<>1
    OR array_lower(ids,1)<>1 OR array_lower(versions,1)<>1 OR actor IS NULL OR acting IS NULL
    OR nullif(current_setting('app.application_id',true),'') IS NOT NULL
    OR nullif(current_setting('app.native_query_data_ceilings',true),'') IS NOT NULL
       AND nullif(current_setting('app.native_query_data_ceilings',true),'')::jsonb <> '[]'::jsonb
    OR nullif(current_setting('app.public_share_root',true),'') IS NOT NULL
    OR nullif(current_setting('app.agent_workspace_id',true),'') IS DISTINCT FROM w::text
  THEN
    RETURN NULL;
  END IF;

  SELECT public.read_application_policy_epoch(w,actor,acting) INTO epoch;
  IF epoch IS NULL THEN RETURN NULL; END IF;

  SELECT jsonb_agg(jsonb_build_object('position', i.position, 'id', i.id, 'version', i.version, 'selection', f.selection,
      'type', f.type_key, 'fields', f.fields, 'recordId', f.resource_id, 'recordVersion', o.record_version, 'scope', o.source_scope) ORDER BY i.position)
  INTO requested
  FROM unnest(ids,versions) WITH ORDINALITY i(id,version,position)
  JOIN public.application_field_resources f ON f.workspace_id=w AND f.id=i.id
  JOIN public.application_field_observations o ON o.workspace_id=w AND o.resource_id=f.id AND o.version=i.version
  WHERE f.origin=native_origin AND f.selected_version IS NULL AND (
    f.type_key IN ('company','person') AND f.selection IN ('query','query_domain')
    OR f.type_key='company' AND f.selection='identity' AND cardinality(f.fields)=0
  );

  IF jsonb_array_length(requested) IS DISTINCT FROM cardinality(ids) THEN RETURN NULL; END IF;

  FOR group_row IN
    SELECT grouped.type_key, grouped.selection, ARRAY(SELECT jsonb_array_elements_text(grouped.fields)) AS fields, grouped.points, grouped.observations
    FROM (
      SELECT p->>'type' AS type_key, p->>'selection' AS selection, p->'fields' AS fields,
        jsonb_agg(jsonb_build_object('id',p->'recordId','version',p->'recordVersion') ORDER BY p->'position') AS points,
        jsonb_agg(p ORDER BY p->'position') AS observations
      FROM jsonb_array_elements(requested) p WHERE p->>'selection' IN('query','identity')
      GROUP BY p->>'type', p->>'selection', p->'fields'
    ) grouped
  LOOP
    observed := public.application_native_crm_query_leaves(w,group_row.type_key,group_row.points,group_row.fields,false,group_row.selection);
    IF observed IS NULL OR EXISTS (
      SELECT 1
      FROM jsonb_array_elements(group_row.observations) WITH ORDINALITY a(point,position)
      LEFT JOIN jsonb_array_elements(observed) WITH ORDINALITY b(leaf,position) USING(position)
      WHERE b.leaf#>>'{sources,0,resourceId}' IS DISTINCT FROM a.point->>'id'
        OR b.leaf#>>'{sources,0,version}' IS DISTINCT FROM a.point->>'version'
        OR (b.leaf#>'{sources,0}')-ARRAY['resourceKind','resourceId','version'] IS DISTINCT FROM a.point->'scope'
    ) THEN
      RETURN NULL;
    END IF;
    SELECT checks || jsonb_agg(jsonb_build_object('ord',a.point->'position',
      'snapshot',b.leaf#>'{sources,0}'||'{"held":false,"validTo":null,"retractedAt":null}'::jsonb))
    INTO checks
    FROM jsonb_array_elements(group_row.observations) WITH ORDINALITY a(point,position)
    JOIN jsonb_array_elements(observed) WITH ORDINALITY b(leaf,position) USING(position);
  END LOOP;

  SELECT checks || coalesce(jsonb_agg(jsonb_build_object('ord',p->'position','snapshot',
    public.read_admitted_application_field_snapshot(w,(p->>'id')::uuid,p->>'version'))),'[]')
  INTO checks FROM jsonb_array_elements(requested) p WHERE p->>'selection'='query_domain';
  IF public.read_application_policy_epoch(w,actor,acting) IS DISTINCT FROM epoch THEN RETURN NULL; END IF;
  RETURN checks;
END $$;
REVOKE ALL ON FUNCTION public.application_native_crm_query_field_snapshots(uuid,uuid[],text[]) FROM PUBLIC;

DO $company_evidence_port$
DECLARE
  definition text := pg_get_functiondef('public.read_admitted_application_field_snapshots(uuid,uuid[],text[])'::regprocedure);
  marker constant text := ' -- Keep the original native facade''s input validation';
BEGIN
  IF cardinality(string_to_array(definition, marker)) <> 2 THEN RAISE EXCEPTION 'native_company_query_evidence_port_changed'; END IF;
  EXECUTE replace(definition, marker, $body$
  DECLARE crm jsonb;
  BEGIN
    crm:=public.application_native_crm_query_field_snapshots(w,ids,versions);
    IF crm IS NOT NULL THEN
      RETURN QUERY SELECT checked.ord,checked.snapshot FROM jsonb_to_recordset(crm) checked(ord integer,snapshot jsonb) ORDER BY checked.ord;
      RETURN;
    END IF;
  END;
$body$||marker);
END $company_evidence_port$;

-- Keep implementation helpers inside the native owner.
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_user') THEN
  REVOKE ALL ON FUNCTION public.application_native_crm_query_kernel_current(),
    public.application_native_crm_query_basis(uuid,text,jsonb),
    public.application_native_crm_query_leaves(uuid,text,jsonb,text[],boolean,text),
    public.application_native_crm_query_field_snapshots(uuid,uuid[],text[])
  FROM app_user;
END IF; END $$;

COMMIT;

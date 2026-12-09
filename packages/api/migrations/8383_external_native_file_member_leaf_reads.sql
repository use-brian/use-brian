-- [COMP:api/external-services] Bound exact native file and member observations by cohort.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;

-- The candidate leaf proof below matches this reviewed canonical capture chain.
-- A different chain keeps serving reads through the full canonical port.
CREATE FUNCTION public.external_native_leaf_contract_current() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT NOT EXISTS (
  SELECT 1 FROM (VALUES
    ('public.read_native_application_record(uuid,text,uuid,text[])','e2b3c12a3bd06efdd1db83b414a5e640e0b3d402a64c9f267c4e39a61b928dd9','plpgsql'),
    ('public.read_native_application_record_before_task_identity(uuid,text,uuid,text[])','5224f4850bb6c7446d1a07ad9f9397584c43360516cc9ccc49bbf880f724aa4c','plpgsql'),
    ('public.observe_application_field_projection(uuid,jsonb,text,uuid,text,text,text,text[])','e98b2198a8793a57c982fa992f92cdd5dec0232b93de28d5b9b49cb4b061e1f5','plpgsql'),
    ('public.application_current_field_snapshot(uuid,uuid)','06f3bd17edf6103a9d2014856a9abff19dba216614e6ce17cb13cd1705355403','plpgsql'),
    ('public.application_compute_field_envelope(uuid,jsonb,text,uuid,text,text,text[],integer)','50973b8ff2d29e46ac9fdc0a424b8100d50ce28d3de6964eee52bde01cda43d7','plpgsql'),
    ('public.application_compute_field_envelope_before_session_eval(uuid,jsonb,text,uuid,text,text,text[],integer)','96caaec1306351ae65ce2f5e20e518bf4ad17638518ee5e573eb5796225d6368','plpgsql'),
    ('public.application_compute_field_envelope_before_query_points(uuid,jsonb,text,uuid,text,text,text[],integer)','5111aa6e6bf60cb0f7f64b5161bf230f3463e7160c2b1584d1e9f59c0e70bde0','plpgsql'),
    ('public.application_compute_field_envelope_before_module_policy(uuid,jsonb,text,uuid,text,text,text[],integer)','663ccc34b9ccac90634056f4268555f9b746b368c04813df21cd6011901dac3c','plpgsql'),
    ('public.read_external_source_dependencies(uuid,text[],uuid[],text[])','49d22c1cfdb98f6eb0d4421a8c080bebc55b3d843f234d0805968366db4186a2','sql'),
    ('public.application_scope_lineage(uuid,text[],uuid[],text[])','0efdc5483eff670a7892484bd68ffdab9df0a332ee07a598a6923b10343fc077','plpgsql'),
    ('public.application_field_envelope_ancestry_allowed(uuid,jsonb)','cbea3f35775f83d3a91316dff1e303405727416957080321e271228ae22bc4eb','plpgsql'),
    ('public.application_canonical_ancestry_allowed(uuid,text,uuid,text,boolean)','98358db685eaa1f10e24abf38585a6a691ae2a8940366eb7f891a8db363ba468','plpgsql')
  ) known(signature,body_sha,language)
  LEFT JOIN pg_catalog.pg_proc p ON p.oid=to_regprocedure(known.signature)
  LEFT JOIN pg_catalog.pg_language l ON l.oid=p.prolang
  WHERE p.oid IS NULL OR p.proowner<>current_user::regrole OR p.prokind<>'f' OR NOT p.prosecdef
   OR p.provolatile<>'v' OR p.proisstrict OR p.proleakproof OR l.lanname<>known.language
   OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp']::text[]
   OR encode(sha256(convert_to(p.prosrc,'UTF8')),'hex') IS DISTINCT FROM known.body_sha
 );
$$;
REVOKE ALL ON FUNCTION public.external_native_leaf_contract_current() FROM PUBLIC;

CREATE FUNCTION public.read_external_native_file_member_records(w uuid,p_type text,p_ids uuid[],p_fields text[])
RETURNS TABLE(ord bigint,value jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 native_origin constant jsonb:='{"kind":"native","moduleKey":"native"}';
 fields text[];
 source_kind text:=CASE p_type WHEN 'file' THEN 'workspace_file' WHEN 'workspace_member' THEN 'workspace_member' END;
 captured jsonb;
BEGIN
 IF w IS NULL OR p_ids IS NULL OR cardinality(p_ids) NOT BETWEEN 1 AND 100 OR array_position(p_ids,NULL) IS NOT NULL
  OR array_ndims(p_ids)<>1 OR array_lower(p_ids,1)<>1 OR source_kind IS NULL THEN RETURN; END IF;
 IF p_fields IS NOT NULL AND cardinality(p_fields) NOT BETWEEN 1 AND 4 THEN RETURN; END IF;
 fields:=coalesce(ARRAY(SELECT field FROM unnest(p_fields) field ORDER BY field), '{}'::text[]);
 IF p_fields IS NULL THEN fields:=ARRAY['mimeType','name','sizeBytes','storageRef']; END IF;
 IF nullif(current_setting('app.application_id',true),'') IS NULL
  AND nullif(current_setting('app.public_share_root',true),'') IS NULL
  AND application_current_maxima() IS NULL
  AND (p_type='file' AND fields IN(ARRAY['mimeType','name','sizeBytes'],ARRAY['mimeType','name','sizeBytes','storageRef'])
    OR p_type='workspace_member' AND p_fields IS NOT NULL AND fields=ARRAY['id'])
  AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_class c ON c.oid='public.entities'::regclass
   WHERE r.rolname=session_user AND (r.rolsuper OR r.rolbypassrls OR pg_has_role(r.oid,c.relowner,'USAGE')))
  AND (p_fields IS NOT NULL OR (fields=ARRAY(SELECT field FROM unnest(application_native_field_keys(p_type)) field ORDER BY field)
   AND NOT EXISTS(SELECT 1 FROM crm_field_definitions f WHERE f.workspace_id=w AND f.entity_kind=p_type AND f.archived_at IS NULL)
   AND NOT EXISTS(SELECT 1 FROM unnest(p_ids) id WHERE application_current_native_field_policy(w,native_origin,p_type,id)->>'registered' IS DISTINCT FROM 'false')))
  AND external_native_leaf_contract_current() IS TRUE
 THEN
 BEGIN
  -- Deduplicate work by native ID. Return one result per input position.
  WITH selected AS MATERIALIZED (
   SELECT input.id,application_field_projection_state(w,native_origin,p_type,input.id,'read',NULL,fields) AS state
   FROM (SELECT DISTINCT id FROM unnest(p_ids) id ORDER BY id) input
  ), identities AS (
   SELECT id,state,
    jsonb_build_object('workspaceId',w,'userId',state#>'{source,userId}','assistantId',state#>'{source,assistantId}',
     'sensitivity',state#>'{source,sensitivity}','compartments',state#>'{source,compartments}','projectIds',state#>'{source,projectIds}') AS scope,
    application_field_digest(jsonb_build_object('workspaceId',w,'origin',native_origin,'typeKey',p_type,'id',id,
     'selection','read','selectedVersion',NULL,'fields',fields,'fieldIdentity',state->'fieldIdentity')) AS identity
   FROM selected
  ), resources AS (
   SELECT *,application_field_resource_uuid(identity) AS field_id FROM identities
  ) SELECT jsonb_object_agg(id,CASE WHEN state IS NOT NULL AND state->'references'='[]'::jsonb
    AND state->'queryPoints' IS NULL AND entity_derivation_envelope_valid(scope) IS TRUE THEN
   jsonb_build_object('resourceId',field_id,'identity',identity,'origin',native_origin,'typeKey',p_type,'id',id,
    'selection','read','selectedVersion',NULL,'fields',fields,'fieldIdentity',state->'fieldIdentity',
    'state',state,'children','[]'::jsonb,'sources','[]'::jsonb,
    'source',scope||jsonb_build_object('resourceKind','application_field','resourceId',field_id,
     'version',application_field_digest(jsonb_build_object('resourceId',field_id,'recordVersion',state->'recordVersion',
      'sourceVersion',state->'sourceVersion','policyVersion',state->'policyVersion','scope',scope,'sources','[]'::jsonb)))) END)
   INTO captured FROM resources;
  IF EXISTS(SELECT 1 FROM jsonb_each(captured) point WHERE
   point.value IS NULL OR point.value='null'::jsonb
   OR point.value#>>'{state,sourceKind}' IS DISTINCT FROM source_kind
   OR point.value#>>'{state,sourceId}' IS DISTINCT FROM point.key
   OR point.value#>>'{state,sourceVersion}' IS NULL
   OR recording_source_read_allowed(w,source_kind,point.key::uuid) IS NOT TRUE
   OR application_native_same_destination(w,source_kind,point.key::uuid,source_kind,point.key::uuid) IS NOT TRUE
   OR point.value#>>'{source,userId}' IS NOT NULL OR point.value#>>'{source,assistantId}' IS NOT NULL
   OR point.value#>'{source,compartments}' IS DISTINCT FROM '[]'::jsonb OR point.value#>'{source,projectIds}' IS DISTINCT FROM '[]'::jsonb
   OR EXISTS(SELECT 1 FROM scope_derivations d WHERE d.workspace_id=w AND d.resource_kind=source_kind AND d.resource_id=point.key::uuid)
   OR EXISTS(SELECT 1 FROM application_scope_source_edges(w,source_kind,point.key::uuid,point.value#>>'{state,sourceVersion}'))
  ) THEN RAISE SQLSTATE 'P8383'; END IF;
  -- No direct edges means there is no transitive lineage or external source.
  -- The ordinary materializer still checks every stored proof for immutability.
  PERFORM application_materialize_field_envelope(w,point.value)
   FROM jsonb_each(captured) point ORDER BY point.value->>'resourceId';
  -- Use fresh admitted state to reproduce the ordinary observer's final proof.
  -- A change rolls back the speculative observations before the exact replay.
  IF EXISTS(WITH current_state AS MATERIALIZED (
   SELECT point.key,point.value,application_field_projection_state(w,native_origin,p_type,point.key::uuid,'read',NULL,fields) AS state
   FROM jsonb_each(captured) point
  ) SELECT 1 FROM current_state point WHERE
   point.state IS DISTINCT FROM point.value->'state'
   OR scope_review_state_held('application_field',(point.value->>'resourceId')::uuid)
   OR p_fields IS NULL AND application_current_native_field_policy(w,native_origin,p_type,point.key::uuid)->>'registered' IS DISTINCT FROM 'false'
   OR EXISTS(SELECT 1 FROM scope_derivations d WHERE d.workspace_id=w AND d.resource_kind=source_kind AND d.resource_id=point.key::uuid)
   OR EXISTS(SELECT 1 FROM application_scope_source_edges(w,source_kind,point.key::uuid,point.value#>>'{state,sourceVersion}'))
  ) OR external_native_leaf_contract_current() IS DISTINCT FROM TRUE THEN RAISE SQLSTATE 'P8383'; END IF;
  RETURN QUERY SELECT input.ord,jsonb_build_object('id',input.id,'recordVersion',captured#>ARRAY[input.id::text,'state','recordVersion'],
   'values',captured#>ARRAY[input.id::text,'state','values'],'sources',jsonb_build_array(captured#>ARRAY[input.id::text,'source']),
   'policyVersion',captured#>ARRAY[input.id::text,'state','policyVersion'],'valueEncodings','{}'::jsonb)
   FROM unnest(p_ids) WITH ORDINALITY input(id,ord) ORDER BY input.ord;
  RETURN;
 EXCEPTION WHEN SQLSTATE 'P8383' THEN NULL;
 END;
 END IF;
 RETURN QUERY SELECT input.ord,read_native_application_record(w,p_type,input.id,p_fields)
  FROM unnest(p_ids) WITH ORDINALITY input(id,ord) ORDER BY input.ord;
END $$;
REVOKE ALL ON FUNCTION public.read_external_native_file_member_records(uuid,text,uuid[],text[]) FROM PUBLIC;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='app_user') THEN
  GRANT EXECUTE ON FUNCTION public.read_external_native_file_member_records(uuid,text,uuid[],text[]) TO app_user;
 END IF;
END $$;
COMMIT;

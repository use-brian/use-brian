BEGIN;
SET LOCAL search_path = pg_catalog, public, pg_temp;

-- [COMP:api/application-records] Exact external Company projections share the
-- canonical leaf observer and keep the original point reader for other inputs.
CREATE FUNCTION public.read_external_native_company_records(w uuid, p_type text, ids uuid[], fields text[])
RETURNS TABLE(ord integer, value jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  fixed_fields constant text[] := ARRAY['domain','name'];
  actor uuid := nullif(current_setting('app.current_user_id',true),'')::uuid;
  candidates jsonb;
  leaves jsonb;
BEGIN
  IF p_type IS DISTINCT FROM 'company' THEN
    RAISE EXCEPTION 'invalid_value' USING ERRCODE='22023';
  END IF;
  IF w IS NULL OR actor IS NULL
    OR nullif(current_setting('app.agent_actor_id',true),'') IS DISTINCT FROM actor::text
    OR nullif(current_setting('app.agent_workspace_id',true),'') IS DISTINCT FROM w::text
    OR NOT EXISTS (
      SELECT 1 FROM public.workspace_members m WHERE m.workspace_id=w AND m.user_id=actor
    ) THEN
    RAISE EXCEPTION 'access_unavailable' USING ERRCODE='42501';
  END IF;
  IF cardinality(ids) BETWEEN 1 AND 101 AND array_position(ids,NULL) IS NULL
    AND cardinality(fields)=2 AND fixed_fields <@ fields THEN
    -- The leaf owner locks and revalidates these versions after its own admission checks.
    WITH requested AS MATERIALIZED (SELECT DISTINCT requested.id FROM unnest(ids) AS requested(id)),
      records AS MATERIALIZED (
        SELECT e.id,e.scope_version FROM requested r JOIN public.entities e
          ON e.workspace_id=w AND e.id=r.id AND e.kind='company'
      )
    SELECT jsonb_agg(jsonb_build_object('id',r.id,'version',r.scope_version::text) ORDER BY r.id)
    INTO candidates FROM records r
    HAVING count(*)=(SELECT count(*) FROM requested);
    IF candidates IS NOT NULL THEN
      leaves:=public.application_native_crm_query_leaves(w,p_type,candidates,fixed_fields,true,'read');
      IF leaves IS NOT NULL THEN
        RETURN QUERY
        SELECT r.position::integer,jsonb_build_object('id',c.id,'recordVersion',c.record_version,
          'values',c.data,'policyVersion',c.policy_version,'sources',c.sources)
        FROM unnest(ids) WITH ORDINALITY r(id,position)
        JOIN jsonb_to_recordset(leaves) c(id uuid,record_version text,data jsonb,policy_version text,sources jsonb) USING(id)
        ORDER BY r.position;
        RETURN;
      END IF;
    END IF;
  END IF;

  RETURN QUERY SELECT r.position::integer,public.read_native_application_record(w,p_type,r.id,fields)
  FROM unnest(ids) WITH ORDINALITY r(id,position) ORDER BY r.position;
END $$;
REVOKE ALL ON FUNCTION public.read_external_native_company_records(uuid,text,uuid[],text[]) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_user') THEN
  GRANT EXECUTE ON FUNCTION public.read_external_native_company_records(uuid,text,uuid[],text[]) TO app_user;
END IF; END $$;

COMMIT;

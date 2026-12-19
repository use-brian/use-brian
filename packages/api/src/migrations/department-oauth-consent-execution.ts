/** [COMP:api/migration-execution-sql] A frozen maximum is not a selected
 * Project. Read a projection only for this one column of this one table.
 * Never change the stored OAuth consent or transfer it to replacement IDs.
 */
const consentProjection = `(
  SELECT a.workspace_id, CASE WHEN a.workspace_id=$1 AND a.audience='brain'
    AND a.application_client_id IS NULL AND a.external_service_id IS NULL AND a.bound_assistant_id IS NULL
    AND a.workspace_mcp_consent->'version'='1'::jsonb
    AND a.workspace_mcp_consent->'contextProjectId'='null'::jsonb
    AND CASE WHEN jsonb_typeof(a.workspace_mcp_consent->'projectIds')='array' THEN
      jsonb_array_length(a.workspace_mcp_consent->'projectIds') BETWEEN 1 AND 4096
      AND NOT EXISTS (
        SELECT FROM jsonb_array_elements(a.workspace_mcp_consent->'projectIds') item
        WHERE NOT EXISTS (
          SELECT FROM public.workspace_projects p
          WHERE p.workspace_id=$1 AND p.id=ANY($2) AND p.department_id IS NULL AND p.status='active'
            AND item=to_jsonb(p.id)
            AND NOT EXISTS (SELECT FROM public.project_shared_scopes s WHERE s.project_id=p.id)))
      ELSE false END
    THEN a.workspace_mcp_consent-'projectIds' ELSE a.workspace_mcp_consent END AS workspace_mcp_consent
  FROM public.oauth_authorizations a
) consent_scan`

export const retirementSetup = `
DO $retirement$
DECLARE
  body text;
  scan constant text := $original$EXECUTE format('SELECT EXISTS(SELECT FROM %I.%I WHERE %s AND %s)',ref.nspname,ref.relname,$original$;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc
    WHERE oid='public.finish_owned_workspace_department_project_cutover(uuid,uuid)'::regprocedure;
  IF encode(sha256(convert_to(body,'UTF8')),'hex') IS DISTINCT FROM
      'f1bc6aaf9d2e539f6dee66062cf11941e6479ddb3ccd3aa38f8e7728b6a01bf6'
    OR position(scan IN body)=0 THEN RAISE EXCEPTION 'unexpected_project_retirement_body'; END IF;
  body := replace(body,scan,$adapted$
    IF ref.relname='oauth_authorizations' AND ref.attname='workspace_mcp_consent' AND NOT EXISTS (
      SELECT FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc f ON f.oid=t.tgfoid
      WHERE t.tgrelid='public.workspace_projects'::regclass AND t.tgname='workspace_project_department_after_cutover'
        AND t.tgenabled IN ('O','A') AND t.tgtype=23 AND t.tgqual IS NULL AND t.tgattr=''::int2vector
        AND f.oid='public.require_department_project_after_cutover()'::regprocedure
        AND encode(sha256(convert_to(f.prosrc,'UTF8')),'hex')='992e0b91604bc1d386bd8a28ab618ca44da90ebc00b88f2e4f42473d8e14bca7'
    ) THEN RAISE EXCEPTION 'retired_project_identity_guard_unavailable'; END IF;
    EXECUTE format('SELECT EXISTS(SELECT FROM %s WHERE %s AND %s)',
      CASE WHEN ref.nspname='public' AND ref.relname='oauth_authorizations' AND ref.attname='workspace_mcp_consent'
        THEN $projection$${consentProjection}$projection$
        ELSE format('%I.%I',ref.nspname,ref.relname) END,
  $adapted$);
  EXECUTE format('CREATE FUNCTION pg_temp.cutover_finish(p_workspace uuid,p_owner uuid)
    RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp
    SET row_security=off AS %L',body);
END
$retirement$;
`

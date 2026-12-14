-- Reviewed, operator-only split plans. A staged destination ID is not a
-- workspace_projects row or a grant. Existing ACLs and resource references
-- stay unchanged. A future apply adapter must independently validate lineage.
BEGIN;

CREATE TABLE public.project_department_split_plans (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  source_project_id uuid NOT NULL,
  reviewed_by_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 2000),
  evidence_digest text NOT NULL CHECK (evidence_digest ~ '^[a-f0-9]{64}$'),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  destinations jsonb NOT NULL CHECK (jsonb_typeof(destinations) = 'array'),
  staged_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  FOREIGN KEY (workspace_id, source_project_id)
    REFERENCES public.workspace_projects(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX project_department_split_plans_source_idx
  ON public.project_department_split_plans (workspace_id, source_project_id);
ALTER TABLE public.project_department_split_plans ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.project_department_split_plans FROM PUBLIC;

CREATE FUNCTION public.prepare_project_department_split(p_workspace uuid, p_source uuid, p_departments uuid[])
RETURNS TABLE (evidence jsonb, evidence_digest text)
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $prepare$
DECLARE
  selected uuid[];
  source jsonb;
  destinations jsonb;
  resources jsonb;
BEGIN
  IF p_workspace IS NULL OR p_source IS NULL OR coalesce(cardinality(p_departments),0) NOT BETWEEN 1 AND 50
     OR array_position(p_departments,NULL::uuid) IS NOT NULL THEN
    RAISE EXCEPTION 'project_department_split_invalid_selection';
  END IF;
  SELECT array_agg(DISTINCT id ORDER BY id) INTO selected FROM unnest(p_departments) d(id);
  IF cardinality(selected) <> cardinality(p_departments) THEN
    RAISE EXCEPTION 'project_department_split_invalid_selection';
  END IF;

  SELECT jsonb_build_object('workspaceId',p.workspace_id,'id',p.id,'name',p.name,'revision',s.revision::text)
    INTO source FROM public.workspace_projects p
    JOIN public.project_shared_scopes s ON s.workspace_id=p.workspace_id AND s.project_id=p.id
    JOIN public.workspaces w ON w.id=p.workspace_id
    WHERE p.workspace_id=p_workspace AND p.id=p_source AND p.status='active' AND s.status='active'
      AND w.department_read_v2 AND w.project_shared_spaces;
  IF source IS NULL THEN RAISE EXCEPTION 'project_department_split_source_unavailable'; END IF;

  SELECT jsonb_agg(jsonb_build_object('departmentId',d.id,'departmentName',d.name,'projectName',source->>'name',
    'eligibleRoster', coalesce((SELECT jsonb_agg(roster.entry ORDER BY roster.kind,roster.principal)
      FROM (
        SELECT m.principal_kind AS kind, coalesce(m.user_id,m.assistant_id) AS principal,
               jsonb_build_object('kind',m.principal_kind,'principalId',coalesce(m.user_id,m.assistant_id),
                 'departmentClearance',e.clearance,'expiresAtEpochSeconds',extract(epoch FROM least(m.expires_at,e.expires_at))) AS entry
          FROM public.project_shared_members m
          JOIN public.department_edges e ON e.workspace_id=m.workspace_id AND e.department_id=d.id
            AND e.principal_kind=m.principal_kind
            AND ((m.principal_kind='user' AND e.user_id=m.user_id)
                 OR (m.principal_kind='assistant' AND e.assistant_id=m.assistant_id))
          WHERE m.workspace_id=p_workspace AND m.project_id=p_source
            AND (m.expires_at IS NULL OR m.expires_at > statement_timestamp())
            AND (e.expires_at IS NULL OR e.expires_at > statement_timestamp())
      ) roster), '[]'::jsonb)) ORDER BY d.id)
  INTO destinations FROM public.workspace_groups d
    WHERE d.workspace_id=p_workspace AND d.id=ANY(selected) AND d.kind='team' AND d.status='active';
  IF coalesce(jsonb_array_length(destinations),0) <> cardinality(selected) THEN
    RAISE EXCEPTION 'project_department_split_destination_unavailable';
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object('kind',v.resource_kind,'id',v.resource_id,
    'departmentIds',v.department_ids,'disposition',v.disposition,'candidateDepartmentId',
    CASE WHEN v.disposition='single_department_candidate' AND v.department_ids[1]=ANY(selected)
         THEN v.department_ids[1] END) ORDER BY v.resource_kind,v.resource_id),'[]'::jsonb)
  INTO resources FROM public.preview_project_department_migration(p_workspace,p_source) v;

  evidence := jsonb_build_object('schemaVersion',1,'source',source,'destinations',destinations,'resources',resources);
  evidence_digest := encode(sha256(convert_to(evidence::text,'UTF8')),'hex');
  RETURN NEXT;
END
$prepare$;

CREATE FUNCTION public.stage_project_department_split(
  p_workspace uuid, p_source uuid, p_plan uuid, p_reviewer uuid, p_departments uuid[],
  p_expected_digest text, p_reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $stage$
DECLARE
  saved public.project_department_split_plans;
  current_evidence record;
  destination_ids jsonb;
BEGIN
  IF p_plan IS NULL OR p_reviewer IS NULL OR p_expected_digest IS NULL OR p_expected_digest !~ '^[a-f0-9]{64}$'
     OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'project_department_split_invalid_review';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.workspace_members m WHERE m.workspace_id=p_workspace
                 AND m.user_id=p_reviewer AND m.role='owner') THEN
    RAISE EXCEPTION 'project_department_split_workspace_owner_required';
  END IF;

  SELECT * INTO saved FROM public.project_department_split_plans p WHERE p.id=p_plan;
  IF FOUND THEN
    IF saved.workspace_id IS DISTINCT FROM p_workspace OR saved.source_project_id IS DISTINCT FROM p_source
      OR saved.reviewed_by_user_id IS DISTINCT FROM p_reviewer OR saved.evidence_digest IS DISTINCT FROM p_expected_digest
      OR saved.reason IS DISTINCT FROM btrim(p_reason)
      OR p_departments IS NULL
      OR (SELECT array_agg((d->>'departmentId')::uuid ORDER BY d->>'departmentId')
          FROM jsonb_array_elements(saved.destinations) d) IS DISTINCT FROM
         (SELECT array_agg(x ORDER BY x) FROM unnest(p_departments) d(x)) THEN
      RAISE EXCEPTION 'project_department_split_plan_conflict';
    END IF;
    RETURN saved.id;
  END IF;

  SELECT * INTO STRICT current_evidence FROM public.prepare_project_department_split(p_workspace,p_source,p_departments);
  IF current_evidence.evidence_digest IS DISTINCT FROM p_expected_digest THEN
    RAISE EXCEPTION 'project_department_split_preview_changed';
  END IF;
  SELECT jsonb_agg(jsonb_build_object('departmentId',d->'departmentId','projectId',gen_random_uuid())
                   ORDER BY d->>'departmentId')
    INTO destination_ids FROM jsonb_array_elements(current_evidence.evidence->'destinations') d;
  INSERT INTO public.project_department_split_plans
    (id,workspace_id,source_project_id,reviewed_by_user_id,reason,evidence_digest,evidence,destinations)
  VALUES (p_plan,p_workspace,p_source,p_reviewer,btrim(p_reason),p_expected_digest,current_evidence.evidence,destination_ids);
  RETURN p_plan;
END
$stage$;

REVOKE ALL ON FUNCTION public.prepare_project_department_split(uuid,uuid,uuid[]),
  public.stage_project_department_split(uuid,uuid,uuid,uuid,uuid[],text,text) FROM PUBLIC;
DO $privileges$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE ALL ON public.project_department_split_plans FROM app_user;
    REVOKE ALL ON FUNCTION public.prepare_project_department_split(uuid,uuid,uuid[]),
      public.stage_project_department_split(uuid,uuid,uuid,uuid,uuid[],text,text) FROM app_user;
  END IF;
END
$privileges$;

COMMIT;

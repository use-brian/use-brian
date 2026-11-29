-- [COMP:api/office-pdf-sessions] Strengthen a session and its private bindings together.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;

-- Binding UPDATE remains unavailable to the runtime role. This narrow owner
-- operation can only strengthen scope; it cannot move/reassign a binding, make
-- a session public, extend its lifetime or clear a source/asset hold.
CREATE FUNCTION public.lift_pdf_session_scope(target uuid, minimum_sensitivity text,
 extra_compartments text[], extra_projects uuid[]) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp
AS $$
DECLARE actor uuid=nullif(current_setting('app.current_user_id',true),'')::uuid;
 parent public.office_artifacts%ROWTYPE;
BEGIN
 IF actor IS NULL OR minimum_sensitivity IS NULL
  OR minimum_sensitivity NOT IN ('public','internal','confidential') THEN RETURN false; END IF;
 SELECT a.* INTO parent FROM public.office_artifacts a WHERE a.id=target
  AND a.family='pdf' AND a.mode='session' AND a.owner_user_id=actor
  AND a.default_workspace_role='deny' AND a.lifecycle_state='active'
  AND a.pdf_intake_state='ready' AND now()<a.expires_at FOR UPDATE;
 IF NOT FOUND OR NOT public.office_artifact_scope_allows(parent.id,parent.workspace_id,true)
  OR public.scope_review_state_held('office_artifact',parent.id) THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM public.workspace_file_session_bindings b
  LEFT JOIN public.workspace_files f ON f.id=b.file_id WHERE b.artifact_id=parent.id AND (
   b.owner_user_id<>actor OR b.workspace_id<>parent.workspace_id OR f.id IS NULL
   OR f.workspace_id<>parent.workspace_id OR f.created_by_user_id IS DISTINCT FROM actor
   OR f.path NOT LIKE '/office/sessions/'||parent.id::text||'/%'
   OR NOT f.metadata @> '{"officeSession":true,"noIndex":true}'::jsonb
  )) THEN RETURN false; END IF;
 UPDATE public.office_artifacts a SET
  sensitivity=CASE WHEN public.sensitivity_rank(a.sensitivity)>=public.sensitivity_rank(minimum_sensitivity) THEN a.sensitivity ELSE minimum_sensitivity END,
  compartments=ARRAY(SELECT DISTINCT x FROM unnest(a.compartments||coalesce(extra_compartments,'{}')) x ORDER BY x),
  project_ids=ARRAY(SELECT DISTINCT x FROM unnest(a.project_ids||coalesce(extra_projects,'{}')) x ORDER BY x),
  updated_at=now() WHERE a.id=parent.id RETURNING a.* INTO parent;
 IF NOT public.office_artifact_scope_allows(parent.id,parent.workspace_id,true) THEN
  RAISE EXCEPTION 'pdf_session_scope_not_available' USING ERRCODE='42501';
 END IF;
 UPDATE public.workspace_file_session_bindings b SET bound_scope=b.bound_scope||jsonb_build_object(
  'sensitivity',CASE WHEN public.sensitivity_rank(b.bound_scope->>'sensitivity')>=public.sensitivity_rank(parent.sensitivity) THEN b.bound_scope->>'sensitivity' ELSE parent.sensitivity END,
  'compartments',ARRAY(SELECT DISTINCT x FROM (
   SELECT jsonb_array_elements_text(b.bound_scope->'compartments') AS x UNION SELECT unnest(parent.compartments)) labels ORDER BY x),
  'projectIds',ARRAY(SELECT DISTINCT x FROM (
   SELECT jsonb_array_elements_text(b.bound_scope->'projectIds') AS x UNION SELECT unnest(parent.project_ids)::text) labels ORDER BY x)
 ) WHERE b.artifact_id=parent.id AND b.owner_user_id=actor AND b.workspace_id=parent.workspace_id;
 RETURN true;
END $$;

-- Repair only currently eligible, unexpired sessions whose already-private
-- bindings lag their parent's scope. Never rebind source proofs or revive a
-- held/revoked source. Original file classifications/bytes remain unchanged;
-- the private binding continues to enforce the stronger current parent scope.
DO $repair_pdf_bindings$
DECLARE parent record; previous_actor text=current_setting('app.current_user_id',true);
BEGIN
 FOR parent IN SELECT a.id,a.owner_user_id,a.sensitivity,a.compartments,a.project_ids
  FROM public.office_artifacts a WHERE a.family='pdf' AND a.mode='session'
   AND a.lifecycle_state='active' AND a.pdf_intake_state='ready' AND now()<a.expires_at
   AND EXISTS(SELECT 1 FROM public.workspace_file_session_bindings b WHERE b.artifact_id=a.id AND (
    public.sensitivity_rank(b.bound_scope->>'sensitivity')<public.sensitivity_rank(a.sensitivity)
    OR NOT b.bound_scope->'compartments' @> to_jsonb(a.compartments)
    OR NOT b.bound_scope->'projectIds' @> to_jsonb(a.project_ids)))
 LOOP
  PERFORM set_config('app.current_user_id',parent.owner_user_id::text,true);
  PERFORM public.lift_pdf_session_scope(parent.id,parent.sensitivity,parent.compartments,parent.project_ids);
 END LOOP;
 PERFORM set_config('app.current_user_id',coalesce(previous_actor,''),true);
END $repair_pdf_bindings$;

COMMIT;

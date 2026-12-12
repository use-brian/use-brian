-- Keep scalar authoring bindings. Only native department Projects add a
-- definition stamp; legacy runs retain 679's original department capture.
BEGIN;
ALTER TABLE public.workflows ADD COLUMN context_compartments text[] NOT NULL DEFAULT '{}';

CREATE FUNCTION public.capture_native_workflow_scope() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE p public.workspace_projects; labels text[];
BEGIN
 SELECT * INTO p FROM public.workspace_projects WHERE id=NEW.context_project_id
   AND department_id IS NOT NULL AND department_seed_source_project_id IS NULL FOR SHARE;
 IF NOT FOUND THEN
   IF NEW.context_compartments IS DISTINCT FROM '{}'::text[] THEN
     RAISE EXCEPTION 'workflow_native_scope_mismatch' USING ERRCODE='23514'; END IF;
   RETURN NEW;
 END IF;
 labels:=ARRAY['project:'||p.id::text,'team:'||p.department_id::text];
 IF p.workspace_id<>NEW.workspace_id OR (NEW.context_group_id IS NOT NULL AND NEW.context_group_id<>p.department_id)
   OR (NEW.context_compartments IS DISTINCT FROM labels AND NOT (TG_OP='INSERT' AND NEW.context_compartments='{}')) THEN
   RAISE EXCEPTION 'workflow_native_scope_mismatch' USING ERRCODE='23514'; END IF;
 IF TG_OP='INSERT' AND (p.status<>'active' OR NOT EXISTS(
    SELECT 1 FROM public.project_shared_scopes s JOIN public.workspace_groups g ON g.workspace_id=s.workspace_id
    WHERE s.project_id=p.id AND s.workspace_id=p.workspace_id AND s.status='active' AND g.id=p.department_id
      AND g.status='active' AND g.kind='team' AND g.compartment_key=labels[2])) THEN
   RAISE EXCEPTION 'workflow_native_scope_unavailable' USING ERRCODE='42501'; END IF;
 NEW.context_compartments:=labels;
 RETURN NEW;
END $$;
CREATE TRIGGER capture_native_workflow_scope BEFORE INSERT OR UPDATE ON public.workflows
 FOR EACH ROW EXECUTE FUNCTION public.capture_native_workflow_scope();
REVOKE ALL ON FUNCTION public.capture_native_workflow_scope() FROM PUBLIC,app_user;

-- 8397 could not admit a scalar-bound native workflow before its label
-- column existed. Do not silently grandfather any out-of-band rows.
DO $$ BEGIN
 IF EXISTS(SELECT FROM public.workflows w JOIN public.workspace_projects p ON p.id=w.context_project_id
   WHERE p.department_id IS NOT NULL AND p.department_seed_source_project_id IS NULL) THEN
   RAISE EXCEPTION 'workflow_native_scope_requires_review'; END IF;
END $$;
CREATE POLICY native_department_project_content_floor ON public.workflows AS RESTRICTIVE FOR ALL TO app_user
 USING (public.native_department_project_read_floor(workspace_id,context_compartments))
 WITH CHECK (public.native_department_project_read_floor(workspace_id,context_compartments));

CREATE OR REPLACE FUNCTION public.guard_workflow_run_department_context() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE parent public.workflows; selected_key text; captured text[];
BEGIN
 IF TG_OP='UPDATE' THEN
   IF ROW(NEW.workspace_id,NEW.workflow_id,NEW.context_compartments) IS DISTINCT FROM
      ROW(OLD.workspace_id,OLD.workflow_id,OLD.context_compartments) OR
      (EXISTS(SELECT FROM unnest(OLD.context_compartments) k WHERE k LIKE 'project:%') AND
       ROW(NEW.context_project_id,NEW.context_group_id,NEW.context_project_ids) IS DISTINCT FROM
       ROW(OLD.context_project_id,OLD.context_group_id,OLD.context_project_ids)) THEN
     RAISE EXCEPTION 'workflow_run_department_immutable' USING ERRCODE='42501'; END IF;
   RETURN NEW;
 END IF;
 SELECT * INTO parent FROM public.workflows WHERE id=NEW.workflow_id AND workspace_id=NEW.workspace_id FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'workflow_run_department_unavailable' USING ERRCODE='42501'; END IF;
 IF cardinality(parent.context_compartments)>0 THEN
   captured:=parent.context_compartments;
   IF NOT EXISTS(SELECT FROM public.workspace_projects p JOIN public.project_shared_scopes s ON s.project_id=p.id AND s.workspace_id=p.workspace_id
     JOIN public.workspace_groups g ON g.id=p.department_id AND g.workspace_id=p.workspace_id
     WHERE p.workspace_id=parent.workspace_id AND p.id=parent.context_project_id AND p.status='active' AND s.status='active'
       AND g.kind='team' AND g.status='active' AND captured=ARRAY['project:'||p.id::text,g.compartment_key]) THEN
     RAISE EXCEPTION 'workflow_run_department_unavailable' USING ERRCODE='42501'; END IF;
   IF (NEW.context_project_id IS NOT NULL AND NEW.context_project_id IS DISTINCT FROM parent.context_project_id)
     OR (cardinality(NEW.context_project_ids)>0 AND NEW.context_project_ids IS DISTINCT FROM ARRAY[parent.context_project_id]) THEN
     RAISE EXCEPTION 'workflow_run_department_mismatch' USING ERRCODE='42501'; END IF;
   IF NOT public.native_department_project_member(parent.workspace_id,parent.context_project_id,'user',coalesce(NEW.triggered_by,parent.created_by))
     OR (nullif(current_setting('app.v2_assistant_id',true),'') IS NOT NULL AND NOT public.native_department_project_member(
        parent.workspace_id,parent.context_project_id,'assistant',nullif(current_setting('app.v2_assistant_id',true),'')::uuid)) THEN
     RAISE EXCEPTION 'workflow_run_department_unavailable' USING ERRCODE='42501'; END IF;
   NEW.context_project_id:=parent.context_project_id;
   NEW.context_project_ids:=ARRAY[parent.context_project_id];
 ELSE
   SELECT compartment_key INTO selected_key FROM public.workspace_groups WHERE id=parent.context_group_id
     AND workspace_id=parent.workspace_id AND kind='team';
   IF parent.context_group_id IS NOT NULL AND selected_key IS NULL THEN
     RAISE EXCEPTION 'workflow_run_department_unavailable' USING ERRCODE='42501'; END IF;
   captured:=CASE WHEN parent.context_group_id IS NULL THEN ARRAY[]::text[] ELSE ARRAY[selected_key] END;
 END IF;
 IF (NEW.context_group_id IS NOT NULL AND NEW.context_group_id IS DISTINCT FROM parent.context_group_id)
    OR (cardinality(NEW.context_compartments)>0 AND NEW.context_compartments IS DISTINCT FROM captured) THEN
   RAISE EXCEPTION 'workflow_run_department_mismatch' USING ERRCODE='42501'; END IF;
 NEW.context_group_id:=parent.context_group_id;
 NEW.context_compartments:=captured;
 RETURN NEW;
END $$;

-- A copy/step may expose a native source even when the target run is
-- unlabelled. Apply the native roster check to every ancestor, in addition
-- to (not instead of) 681's department and blueprint evidence checks.
DO $$
DECLARE body text:=pg_get_functiondef('public.workflow_run_department_allows(uuid,uuid)'::regprocedure);
 marker text:='WHERE ws.department_read_v2 AND ('||chr(10)||'        w.id IS NULL';
BEGIN
 IF length(body)-length(replace(body,marker,''))<>length(marker) THEN RAISE EXCEPTION 'workflow_lineage_guard_changed'; END IF;
 EXECUTE replace(body,marker,$clause$WHERE EXISTS(SELECT FROM unnest(r.context_compartments || w.context_compartments) k
       JOIN public.workspace_projects p ON k='project:'||p.id::text AND p.workspace_id=r.workspace_id
       WHERE p.department_id IS NOT NULL AND p.department_seed_source_project_id IS NULL
         AND (NOT public.native_department_project_member(p.workspace_id,p.id,'user',actor)
           OR (nullif(current_setting('app.v2_assistant_id',true),'') IS NOT NULL AND NOT public.native_department_project_member(
               p.workspace_id,p.id,'assistant',nullif(current_setting('app.v2_assistant_id',true),'')::uuid))))
       OR ws.department_read_v2 AND (
        w.id IS NULL$clause$);
END $$;

-- Refresh the canonical witness only in the reviewed migration, never during
-- authentication of an existing installation.
DO $$ BEGIN
 IF public.native_turn_contract_witness_refresh() IS NOT TRUE THEN
  RAISE EXCEPTION 'department_project_turn_contract_unavailable';
 END IF;
END $$;
COMMIT;

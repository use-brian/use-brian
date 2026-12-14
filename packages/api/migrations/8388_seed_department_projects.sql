-- Initial departmental Project provisioning: copy names, not data or grants.
-- The new rows are parked until a later release installs departmental Project
-- enforcement on every read/write lane. Do not substitute the legacy ACL.
BEGIN;

ALTER TABLE public.workspace_projects
  ADD COLUMN department_id uuid,
  ADD COLUMN department_seed_source_project_id uuid,
  ADD CONSTRAINT workspace_projects_department_fkey FOREIGN KEY (workspace_id, department_id)
    REFERENCES public.workspace_groups(workspace_id, id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT workspace_projects_department_seed_source_fkey FOREIGN KEY (workspace_id, department_seed_source_project_id)
    REFERENCES public.workspace_projects(workspace_id, id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT workspace_projects_department_seed_parked CHECK (
    department_seed_source_project_id IS NULL
    OR (department_id IS NOT NULL AND department_seed_source_project_id <> id AND status = 'archived')
  );
CREATE UNIQUE INDEX workspace_projects_workspace_normalized_name_unscoped_key
  ON public.workspace_projects (workspace_id, normalized_name) WHERE department_id IS NULL;
CREATE UNIQUE INDEX workspace_projects_department_normalized_name_key
  ON public.workspace_projects (workspace_id, department_id, normalized_name) WHERE department_id IS NOT NULL;
CREATE UNIQUE INDEX workspace_projects_department_seed_source_key
  ON public.workspace_projects (workspace_id, department_id, department_seed_source_project_id)
  WHERE department_seed_source_project_id IS NOT NULL;
ALTER TABLE public.workspace_projects DROP CONSTRAINT workspace_projects_workspace_id_normalized_name_key;

-- Keep legacy create/rename's friendly conflict check in the old namespace.
-- Do not change their ownership, grants, or any other function metadata.
DO $legacy_namespace$
DECLARE
  target regprocedure;
  definition text;
  before_clause text;
  signatures text[] := ARRAY['public.project_shared_create(uuid,text,text,text,uuid[],uuid[])',
    'public.project_shared_update_details(uuid,text,text,text,bigint)'];
  clauses text[] := ARRAY['p.workspace_id = p_workspace AND p.normalized_name = lower(v_name)',
    'p.workspace_id = lk.workspace_id AND p.normalized_name = lower(v_name)'];
BEGIN
  FOR i IN 1..cardinality(signatures) LOOP
    target := signatures[i]::regprocedure;
    definition := pg_get_functiondef(target);
    before_clause := clauses[i];
    IF length(definition) - length(replace(definition,before_clause,'')) <> length(before_clause) THEN
      RAISE EXCEPTION 'department_project_seed_name_check_changed: %', target;
    END IF;
    EXECUTE replace(definition,before_clause,before_clause || ' AND p.department_id IS NULL');
  END LOOP;
END
$legacy_namespace$;

-- Even the legacy workspace-owner oversight path must not surface a parked
-- destination. Ordinary app writes cannot create or mutate one either.
CREATE POLICY workspace_projects_department_seed_hidden ON public.workspace_projects
  AS RESTRICTIVE FOR ALL USING (department_id IS NULL) WITH CHECK (department_id IS NULL);
-- Scope summaries query this table directly. Its legacy oversight policy
-- alone would list the parked IDs even though the Project rows are hidden.
CREATE POLICY project_shared_scopes_department_seed_hidden ON public.project_shared_scopes
  AS RESTRICTIVE FOR SELECT USING (EXISTS (
    SELECT 1 FROM public.workspace_projects p
    WHERE p.workspace_id = project_shared_scopes.workspace_id AND p.id = project_shared_scopes.project_id
      AND p.department_id IS NULL
  ));

CREATE FUNCTION public.guard_parked_department_project()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM public.workspace_projects p
             WHERE p.id = NEW.project_id AND p.department_seed_source_project_id IS NOT NULL) THEN
    IF TG_TABLE_NAME = 'project_shared_scopes' THEN
      IF NEW.status = 'quarantined' THEN RETURN NEW; END IF;
    END IF;
    RAISE EXCEPTION 'department_project_seed_inactive' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$guard$;
REVOKE ALL ON FUNCTION public.guard_parked_department_project() FROM PUBLIC;
DO $privileges$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE ALL ON FUNCTION public.guard_parked_department_project() FROM app_user;
  END IF;
END
$privileges$;
CREATE TRIGGER project_shared_scopes_department_seed_parked
  BEFORE INSERT OR UPDATE ON public.project_shared_scopes
  FOR EACH ROW EXECUTE FUNCTION public.guard_parked_department_project();
CREATE TRIGGER project_shared_members_department_seed_parked
  BEFORE INSERT OR UPDATE ON public.project_shared_members
  FOR EACH ROW EXECUTE FUNCTION public.guard_parked_department_project();
CREATE TRIGGER project_shared_owners_department_seed_parked
  BEFORE INSERT OR UPDATE ON public.project_shared_owners
  FOR EACH ROW EXECUTE FUNCTION public.guard_parked_department_project();

INSERT INTO public.workspace_projects
  (workspace_id, department_id, department_seed_source_project_id, name, normalized_name, status, created_by)
SELECT p.workspace_id, d.id, p.id, p.name, p.normalized_name, 'archived', p.created_by
FROM public.workspace_projects p
JOIN public.project_shared_scopes s ON s.workspace_id=p.workspace_id AND s.project_id=p.id AND s.status='active'
JOIN public.workspace_groups d ON d.workspace_id=p.workspace_id AND d.kind='team' AND d.status='active'
WHERE p.department_id IS NULL AND p.status='active'
  AND p.workspace_id = nullif(current_setting('app.department_project_preview_workspace',true),'')::uuid
  AND p.workspace_id IS DISTINCT FROM nullif(current_setting('app.migrating_department_project_workspace',true),'')::uuid;

INSERT INTO public.project_shared_scopes (project_id, workspace_id, status, origin, created_by)
SELECT id, workspace_id, 'quarantined', 'created', created_by
FROM public.workspace_projects WHERE department_seed_source_project_id IS NOT NULL;

COMMIT;

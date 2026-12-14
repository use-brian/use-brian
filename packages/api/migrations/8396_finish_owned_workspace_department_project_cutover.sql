-- Seal the selected workspace's cutover only after native departmental
-- destinations are independent of legacy Projects. Preserve audit IDs, not
-- old Project objects or old Project admission as a compatibility fallback.
BEGIN;

CREATE TABLE public.owned_workspace_department_project_cutovers (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
  owner_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  retired_projects integer NOT NULL CHECK (retired_projects>=0),
  completed_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
-- Audit identity, not a live Project binding. No catalogue FK in either direction.
CREATE TABLE public.owned_workspace_project_provision_receipts (
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  source_id uuid NOT NULL, department_id uuid NOT NULL, destination_id uuid NOT NULL UNIQUE,
  PRIMARY KEY (workspace_id,source_id,department_id)
);
ALTER TABLE public.owned_workspace_project_provision_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.owned_workspace_project_provision_receipts FROM PUBLIC,app_user;

CREATE TABLE public.owned_workspace_retired_project_ids (
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  transaction_id xid8 NOT NULL,
  PRIMARY KEY(workspace_id,project_id)
);
-- Evidence belongs to the retired identity, never to a new department roster.
CREATE TABLE public.owned_workspace_retired_project_audit_events (
  event_id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  event jsonb NOT NULL,
  FOREIGN KEY (workspace_id,project_id) REFERENCES public.owned_workspace_retired_project_ids ON DELETE CASCADE
);
ALTER TABLE public.owned_workspace_retired_project_audit_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.owned_workspace_retired_project_audit_events FROM PUBLIC,app_user;
ALTER TABLE public.owned_workspace_department_project_cutovers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.owned_workspace_retired_project_ids ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.owned_workspace_department_project_cutovers,public.owned_workspace_retired_project_ids FROM PUBLIC;

-- The archive-only trigger still applies to all ordinary callers. The exact
-- workspace and legacy Project must have an owner-pool cutover receipt in
-- this deletion transaction (no GUC or client-supplied capability).
DO $guard$
DECLARE
  routine regprocedure := 'public.prevent_project_delete()'::regprocedure;
  definition text := pg_get_functiondef(routine);
  marker text := 'IF EXISTS (SELECT 1 FROM public.workspaces WHERE id = OLD.workspace_id) THEN';
  extension text := 'IF OLD.department_id IS NULL AND EXISTS (SELECT 1 FROM public.owned_workspace_retired_project_ids r WHERE r.workspace_id=OLD.workspace_id AND r.project_id=OLD.id AND r.transaction_id=pg_current_xact_id_if_assigned()) THEN RETURN OLD; END IF;';
BEGIN
  IF length(definition)-length(replace(definition,marker,''))<>length(marker) THEN
    RAISE EXCEPTION 'department_project_archive_guard_changed';
  END IF;
  EXECUTE replace(definition,marker,extension||chr(10)||marker);
END
$guard$;

CREATE FUNCTION public.require_department_project_after_cutover()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $require$
BEGIN
  IF EXISTS (SELECT 1 FROM public.owned_workspace_department_project_cutovers c WHERE c.workspace_id=NEW.workspace_id) THEN
    IF NEW.department_id IS NULL OR NEW.department_seed_source_project_id IS NOT NULL OR NEW.department_browse_enabled
      OR EXISTS (SELECT 1 FROM public.owned_workspace_retired_project_ids r WHERE r.workspace_id=NEW.workspace_id AND r.project_id=NEW.id)
      OR NOT EXISTS (SELECT 1 FROM public.workspace_groups g WHERE g.id=NEW.department_id AND g.workspace_id=NEW.workspace_id AND g.kind='team') THEN
      RAISE EXCEPTION 'department_project_required' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END
$require$;
REVOKE ALL ON FUNCTION public.require_department_project_after_cutover() FROM PUBLIC;
CREATE TRIGGER workspace_project_department_after_cutover
  BEFORE INSERT OR UPDATE ON public.workspace_projects
  FOR EACH ROW EXECUTE FUNCTION public.require_department_project_after_cutover();

CREATE FUNCTION public.finish_owned_workspace_department_project_cutover(p_workspace uuid,p_owner uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,public,pg_temp SET row_security=off
AS $finish$
DECLARE
  old_ids uuid[];
  old_labels text[];
  detached record;
  ref record;
  forced record;
  occupied boolean;
  retired integer;
BEGIN
  PERFORM 1 FROM public.workspaces w JOIN public.workspace_members m ON m.workspace_id=w.id
    AND m.user_id=w.owner_user_id AND m.role='owner'
  WHERE w.id=p_workspace AND w.owner_user_id=p_owner AND w.department_read_v2 AND w.project_shared_spaces
  FOR UPDATE OF w FOR SHARE OF m;
  IF NOT FOUND THEN RAISE EXCEPTION 'owned_workspace_project_focus_target_mismatch'; END IF;

  SELECT c.retired_projects INTO retired FROM public.owned_workspace_department_project_cutovers c WHERE c.workspace_id=p_workspace;
  IF FOUND THEN RETURN jsonb_build_object('retiredLegacyProjects',retired,'replayed',true); END IF;
  SELECT c.retained_project_chats,c.retained_project_tasks INTO detached
    FROM public.owned_workspace_project_focus_cleanup c WHERE c.workspace_id=p_workspace AND c.detached_tasks IS NOT NULL FOR UPDATE;
  IF NOT FOUND OR detached.retained_project_chats<>0 OR detached.retained_project_tasks<>0 THEN
    RAISE EXCEPTION 'department_project_cutover_has_retained_web_chats_or_tasks';
  END IF;

  PERFORM p.id FROM public.workspace_projects p WHERE p.workspace_id=p_workspace ORDER BY p.id FOR UPDATE;
  SELECT coalesce(array_agg(p.id ORDER BY p.id),'{}'),coalesce(array_agg('project:'||p.id::text ORDER BY p.id),'{}')
    INTO old_ids,old_labels FROM public.workspace_projects p WHERE p.workspace_id=p_workspace AND p.department_id IS NULL;
  -- A browse shell, or a live department Project with an old authority link,
  -- is not a destination. The product must land native admission first.
  IF NOT EXISTS (SELECT 1 FROM public.workspace_groups d WHERE d.workspace_id=p_workspace AND d.kind='team' AND d.status='active')
    OR EXISTS (SELECT 1 FROM public.workspace_projects p WHERE p.workspace_id=p_workspace AND p.department_id IS NOT NULL
      AND (p.department_seed_source_project_id IS NOT NULL OR p.department_browse_enabled))
    OR EXISTS (
      SELECT 1 FROM public.workspace_projects old
      CROSS JOIN public.workspace_groups d
      WHERE old.workspace_id=p_workspace AND old.id=ANY(old_ids) AND old.status='active'
        AND d.workspace_id=p_workspace AND d.kind='team' AND d.status='active'
        AND NOT EXISTS (SELECT 1 FROM public.workspace_projects p
          JOIN public.project_shared_scopes s ON s.workspace_id=p.workspace_id AND s.project_id=p.id AND s.status='active'
          JOIN public.owned_workspace_project_provision_receipts proof ON proof.workspace_id=p.workspace_id
            AND proof.destination_id=p.id AND proof.department_id=d.id AND proof.source_id=old.id
          WHERE p.workspace_id=p_workspace AND p.department_id=d.id AND p.normalized_name=old.normalized_name AND p.status='active')
    ) THEN RAISE EXCEPTION 'department_project_native_destinations_unavailable'; END IF;

  -- Real deployments run migrations as an ordinary table owner. FORCE RLS
  -- still applies to that owner. Inspect only the FK/array tables below with
  -- their complete visibility: ALTER takes an exclusive transactional lock,
  -- the original setting is restored before returning, and any error rolls
  -- back both the cutover and the setting. No application reader bypasses RLS.
  -- One inventory drives both visibility and scanning. Include indirectly
  -- addressed rows (e.g. ingest_rules, api_keys, assistant_playbook_rules):
  -- the retiring UUIDs are globally unique even without a workspace column.
  -- Audit before/after images, previous_scope and historical reclassification
  -- arrays are not admission. Never search arbitrary JSON payloads for IDs.
  CREATE TEMP TABLE pg_temp.department_project_scope_scan ON COMMIT DROP AS
    SELECT c.oid,n.nspname,c.relname,a.attname,a.atttypid,
      EXISTS (SELECT FROM pg_attribute w WHERE w.attrelid=c.oid AND NOT w.attisdropped AND w.attname='workspace_id') AS addressed
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind IN ('r','p') AND NOT a.attisdropped AND (
      (a.atttypid='uuid[]'::regtype AND a.attname IN ('project_ids','context_project_ids','binding_project_ids','admitted_project_ids','decision_project_ids'))
      OR (a.atttypid='text[]'::regtype AND a.attname IN ('compartments','context_compartments','required_compartments','binding_compartments','admitted_compartments','decision_compartments'))
      OR (a.atttypid='text'::regtype AND a.attname='compartment_key' AND c.relname IN ('workspace_group_compartment_grants','member_compartment_grants'))
      OR (a.atttypid='jsonb'::regtype AND (a.attname IN (
        'admission_binding','bound_scope','intake_binding','workspace_mcp_consent','maximum_grant','maximum_grants',
        'authoring_authority','execution_authority','invocation_authority','workflow_authoring_snapshot','scheduled_job_snapshot',
        'authority_projection','destination_projection','department_binding',
        'scope_snapshot','scope_source','event_binding','source_ceiling','input_scope','run_scope_evidence','feed_scope')
        OR (a.attname='scope' AND c.relname IN ('feed_post_confirmations','feed_learning_outputs'))
        OR (a.attname='source_scope' AND c.relname='application_field_observations')
        OR (a.attname='scope_sources' AND c.relname NOT IN ('workspace_audit_log','association_audit_log')))));
  CREATE TEMP TABLE pg_temp.department_project_forced_scan(oid oid PRIMARY KEY) ON COMMIT DROP;
  INSERT INTO pg_temp.department_project_forced_scan
    SELECT c.oid FROM pg_class c WHERE c.relforcerowsecurity AND (
      EXISTS (SELECT FROM pg_constraint k WHERE k.conrelid=c.oid AND k.contype='f'
        AND k.confrelid IN ('public.workspace_projects'::regclass,'public.project_shared_scopes'::regclass))
      OR EXISTS (SELECT FROM pg_temp.department_project_scope_scan s WHERE s.oid=c.oid));
  FOR forced IN SELECT n.nspname,c.relname FROM pg_temp.department_project_forced_scan f
    JOIN pg_catalog.pg_class c ON c.oid=f.oid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace ORDER BY n.nspname,c.relname
  LOOP
    EXECUTE format('ALTER TABLE ONLY %I.%I NO FORCE ROW LEVEL SECURITY',forced.nspname,forced.relname);
  END LOOP;

  -- Never let SET NULL or CASCADE silently remove an application binding.
  -- Only old Project catalogue/roster metadata may cascade. Audit/receipt
  -- dependencies outside these tables must be explicitly migrated first.
  FOR ref IN
    SELECT DISTINCT n.nspname,c.relname,a.attname
    FROM pg_catalog.pg_constraint k
    JOIN pg_catalog.pg_class c ON c.oid=k.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_catalog.pg_attribute src ON src.attrelid=k.confrelid AND src.attname='id'
    JOIN pg_catalog.pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=k.conkey[array_position(k.confkey,src.attnum)]
    WHERE k.contype='f' AND k.confrelid='public.workspace_projects'::regclass
      AND NOT (n.nspname='public' AND c.relname IN ('project_shared_scopes','workspace_project_members','assistant_project_grants'))
  LOOP
    EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.%I WHERE %I=ANY($1))',ref.nspname,ref.relname,ref.attname) INTO occupied USING old_ids;
    IF occupied THEN RAISE EXCEPTION 'department_project_cutover_has_reference: %.%',ref.nspname,ref.relname; END IF;
  END LOOP;
  INSERT INTO public.owned_workspace_retired_project_ids(workspace_id,project_id,transaction_id)
    SELECT p_workspace,i,pg_current_xact_id() FROM unnest(old_ids) i;
  -- Move full rows before the scope cascade, with complete RLS visibility.
  -- Freeze event writes until commit so no late event can miss the archive.
  LOCK TABLE public.project_shared_audit_events IN SHARE ROW EXCLUSIVE MODE;
  WITH moved AS (
    DELETE FROM public.project_shared_audit_events e WHERE e.project_id=ANY(old_ids) RETURNING e.*
  )
  INSERT INTO public.owned_workspace_retired_project_audit_events(event_id,workspace_id,project_id,event)
    SELECT m.id,m.workspace_id,m.project_id,to_jsonb(m) FROM moved m;
  -- Shared scope metadata itself has children (Pages, briefs, harnesses,
  -- etc.). Treat non-roster children as blockers, even if their FK cascades.
  FOR ref IN
    SELECT DISTINCT n.nspname,c.relname,a.attname
    FROM pg_catalog.pg_constraint k
    JOIN pg_catalog.pg_class c ON c.oid=k.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_catalog.pg_attribute src ON src.attrelid=k.confrelid AND src.attname='project_id'
    JOIN pg_catalog.pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=k.conkey[array_position(k.confkey,src.attnum)]
    WHERE k.contype='f' AND k.confrelid='public.project_shared_scopes'::regclass
      AND NOT (n.nspname='public' AND c.relname IN ('project_shared_members','project_shared_owners'))
  LOOP
    EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.%I WHERE %I=ANY($1))',ref.nspname,ref.relname,ref.attname) INTO occupied USING old_ids;
    IF occupied THEN RAISE EXCEPTION 'department_project_cutover_has_reference: %.%',ref.nspname,ref.relname; END IF;
  END LOOP;

  FOR ref IN SELECT * FROM pg_temp.department_project_scope_scan ORDER BY oid,attname
  LOOP
    EXECUTE format('LOCK TABLE %I.%I IN SHARE MODE',ref.nspname,ref.relname);
    -- JSON bindings include nested ceilings/grant paths. Compare entire JSON
    -- string values, not a textual substring of a serialized document.
    EXECUTE format('SELECT EXISTS(SELECT FROM %I.%I WHERE %s AND %s)',ref.nspname,ref.relname,
      CASE WHEN ref.addressed THEN '(workspace_id=$1 OR workspace_id IS NULL)' ELSE 'true' END,
      CASE ref.atttypid WHEN 'uuid[]'::regtype THEN format('%I && $2',ref.attname)
        WHEN 'text[]'::regtype THEN format('%I && $3',ref.attname)
        WHEN 'text'::regtype THEN format('%I=ANY($3)',ref.attname)
        ELSE format('EXISTS(SELECT FROM (
          SELECT v FROM jsonb_path_query(%1$I,''strict $.** ? (@.type() == "string")'') v
          UNION ALL SELECT k FROM jsonb_path_query(%1$I,''strict $.** ? (@.type() == "object").keyvalue().key'') k
        ) tokens WHERE lower(v #>> ''{}'')=ANY($2::text[] || $3))',ref.attname) END)
      INTO occupied USING p_workspace,old_ids,old_labels;
    IF occupied THEN RAISE EXCEPTION 'department_project_cutover_has_scope: %.%.%',ref.nspname,ref.relname,ref.attname; END IF;
  END LOOP;
  DROP TABLE pg_temp.department_project_scope_scan;
  IF EXISTS(SELECT 1 FROM public.tasks t WHERE t.workspace_id=p_workspace AND t.home_kind='project' AND t.home_id=ANY(old_ids)) THEN
    RAISE EXCEPTION 'department_project_cutover_has_task_home';
  END IF;

  FOR forced IN SELECT n.nspname,c.relname FROM pg_temp.department_project_forced_scan f
    JOIN pg_catalog.pg_class c ON c.oid=f.oid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace ORDER BY n.nspname,c.relname
  LOOP
    EXECUTE format('ALTER TABLE ONLY %I.%I FORCE ROW LEVEL SECURITY',forced.nspname,forced.relname);
  END LOOP;
  DROP TABLE pg_temp.department_project_forced_scan;
  DELETE FROM public.workspace_projects p WHERE p.workspace_id=p_workspace AND p.id=ANY(old_ids) AND p.department_id IS NULL;
  GET DIAGNOSTICS retired=ROW_COUNT;
  IF retired<>cardinality(old_ids) OR EXISTS(SELECT 1 FROM public.workspace_projects p WHERE p.workspace_id=p_workspace AND p.department_id IS NULL) THEN
    RAISE EXCEPTION 'department_project_cutover_incomplete';
  END IF;
  INSERT INTO public.owned_workspace_department_project_cutovers(workspace_id,owner_id,retired_projects) VALUES(p_workspace,p_owner,retired);
  RETURN jsonb_build_object('retiredLegacyProjects',retired,'replayed',false);
END
$finish$;
REVOKE ALL ON FUNCTION public.finish_owned_workspace_department_project_cutover(uuid,uuid) FROM PUBLIC;
DO $privileges$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_user') THEN
    REVOKE ALL ON public.owned_workspace_department_project_cutovers,public.owned_workspace_retired_project_ids FROM app_user;
    REVOKE ALL ON FUNCTION public.finish_owned_workspace_department_project_cutover(uuid,uuid),public.require_department_project_after_cutover() FROM app_user;
  END IF;
END
$privileges$;
COMMIT;

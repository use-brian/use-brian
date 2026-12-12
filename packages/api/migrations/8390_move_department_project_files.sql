-- Unattended cutover for standalone native workspace files. A candidate
-- from 8389 is not enough: lock the live roots and recheck the scope, state,
-- and dependency boundaries. Keep the original Project ACL in compartments.
BEGIN;

CREATE FUNCTION public.move_department_project_files(p_workspace uuid, p_source uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $move$
DECLARE
  destination record;
  old_row public.workspace_files;
  moved public.workspace_files;
  fk record;
  referenced boolean;
  old_project_label text := 'project:' || p_source::text;
  next_project_label text;
  expected_compartments text[];
  total integer := 0;
BEGIN
  -- Serialize with writes that change the workspace's scope capability. No
  -- mutation is allowed for the parked Projects installed by migration 8388.
  PERFORM 1 FROM public.workspaces w WHERE w.id=p_workspace
    AND w.department_read_v2 AND w.project_shared_spaces FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  PERFORM 1 FROM public.workspace_projects p
    JOIN public.project_shared_scopes s ON s.workspace_id=p.workspace_id AND s.project_id=p.id
    WHERE p.workspace_id=p_workspace AND p.id=p_source AND p.department_id IS NULL
      AND p.status='active' AND s.status='active' FOR SHARE OF p,s;
  IF NOT FOUND THEN RETURN 0; END IF;

  FOR destination IN
    SELECT p.id, d.compartment_key
    FROM public.workspace_projects p
    JOIN public.project_shared_scopes s ON s.workspace_id=p.workspace_id AND s.project_id=p.id
    JOIN public.workspace_groups d ON d.workspace_id=p.workspace_id AND d.id=p.department_id
    WHERE p.workspace_id=p_workspace AND p.department_seed_source_project_id=p_source
      AND p.status='active' AND s.status='active' AND d.kind='team' AND d.status='active'
      AND d.compartment_key='team:'||d.id::text
    ORDER BY p.id FOR SHARE OF p,s,d
  LOOP
    next_project_label := 'project:' || destination.id::text;
    FOR old_row IN
      SELECT f.* FROM public.workspace_files f
      WHERE f.workspace_id=p_workspace AND f.project_ids=ARRAY[p_source]
        AND f.compartments @> ARRAY[old_project_label,destination.compartment_key]
        AND f.compartments <@ ARRAY[old_project_label,destination.compartment_key]
        AND f.valid_to IS NULL AND f.superseded_by IS NULL AND f.retracted_at IS NULL AND NOT f.scope_held
        AND f.purpose='operational' AND f.source='user' AND f.upload_identity IS NOT NULL
        AND f.source_episode_id IS NULL AND f.created_by_assistant_id IS NULL AND cardinality(f.related_ids)=0
      ORDER BY f.id FOR UPDATE OF f
    LOOP
      -- Move only standalone uploads. A linked file may have versioned parent
      -- receipts or live descendants; those need a family-specific transition.
      IF EXISTS (SELECT 1 FROM public.workspace_files prior WHERE prior.workspace_id=p_workspace AND prior.superseded_by=old_row.id)
        OR EXISTS (SELECT 1 FROM public.scope_resource_states state WHERE state.workspace_id=p_workspace
                   AND state.resource_kind='workspace_file' AND state.resource_id=old_row.id)
        OR EXISTS (SELECT 1 FROM public.scope_derivations d WHERE d.workspace_id=p_workspace
                   AND d.resource_kind='workspace_file' AND d.resource_id=old_row.id)
        OR EXISTS (SELECT 1 FROM public.application_scope_source_edges(p_workspace,'workspace_file',old_row.id,old_row.scope_version::text))
        OR EXISTS (SELECT 1 FROM public.scope_descendant_resources(p_workspace,'workspace_file',old_row.id)) THEN CONTINUE; END IF;

      -- A foreign key to a stable file ID does not guarantee that its reader
      -- accepts a later scope version. Do not move a file referenced by any
      -- such table (attachments, recordings, Office, ingestion, and so on).
      referenced := false;
      FOR fk IN
        SELECT n.nspname, c.relname, a.attname
        FROM pg_catalog.pg_constraint k
        JOIN pg_catalog.pg_class c ON c.oid=k.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        JOIN pg_catalog.pg_attribute src ON src.attrelid=k.confrelid AND src.attname='id'
        JOIN pg_catalog.pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=k.conkey[array_position(k.confkey,src.attnum)]
        WHERE k.contype='f' AND k.confrelid='public.workspace_files'::regclass
      LOOP
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I WHERE %I = $1)',fk.nspname,fk.relname,fk.attname)
          INTO referenced USING old_row.id;
        EXIT WHEN referenced;
      END LOOP;
      IF referenced THEN CONTINUE; END IF;

      expected_compartments := array_append(old_row.compartments,next_project_label);
      UPDATE public.workspace_files f SET project_ids=ARRAY[destination.id], compartments=expected_compartments
        WHERE f.workspace_id=p_workspace AND f.id=old_row.id AND f.scope_version=old_row.scope_version
        RETURNING f.* INTO moved;
      IF NOT FOUND OR moved.scope_version <= old_row.scope_version
        OR moved.project_ids IS DISTINCT FROM ARRAY[destination.id] OR moved.compartments IS DISTINCT FROM expected_compartments
        OR moved.sensitivity IS DISTINCT FROM old_row.sensitivity OR moved.user_id IS DISTINCT FROM old_row.user_id
        OR moved.assistant_id IS DISTINCT FROM old_row.assistant_id OR moved.storage_uri IS DISTINCT FROM old_row.storage_uri
        OR moved.valid_to IS DISTINCT FROM old_row.valid_to OR moved.retracted_at IS DISTINCT FROM old_row.retracted_at
        OR moved.scope_held IS DISTINCT FROM old_row.scope_held THEN
        RAISE EXCEPTION 'department_project_file_move_scope_changed';
      END IF;
      INSERT INTO public.context_scope_reclassification_events
        (workspace_id,primitive,row_id,previous_compartments,next_compartments,previous_project_ids,next_project_ids,actor_user_id,reason,widening)
      VALUES (p_workspace,'workspace_file',moved.id,old_row.compartments,moved.compartments,old_row.project_ids,moved.project_ids,
        NULL,'Unattended department Project migration; original ACL retained',false);
      total := total + 1;
    END LOOP;
  END LOOP;
  RETURN total;
END
$move$;

REVOKE ALL ON FUNCTION public.move_department_project_files(uuid,uuid) FROM PUBLIC;
DO $run$
DECLARE source record;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_user') THEN
    REVOKE ALL ON FUNCTION public.move_department_project_files(uuid,uuid) FROM app_user;
  END IF;
  -- Activation releases invoke this same function in their activation
  -- transaction. Parked installations do not lose access to existing files.
  FOR source IN
    SELECT DISTINCT p.workspace_id,p.department_seed_source_project_id AS id
    FROM public.workspace_projects p
    JOIN public.project_shared_scopes s ON s.workspace_id=p.workspace_id AND s.project_id=p.id
    WHERE p.department_seed_source_project_id IS NOT NULL AND p.status='active' AND s.status='active'
    ORDER BY p.workspace_id,p.department_seed_source_project_id
  LOOP
    PERFORM public.move_department_project_files(source.workspace_id,source.id);
  END LOOP;
END
$run$;

COMMIT;

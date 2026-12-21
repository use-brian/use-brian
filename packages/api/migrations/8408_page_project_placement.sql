-- [COMP:api/saved-views-store] A Page's shared collection is an audience,
-- not just Project focus. Resolve its native Department from the registry on
-- every operation, including child-table checks through the root resolver.
BEGIN;

CREATE OR REPLACE FUNCTION public.saved_view_operation_scope_allows(
  w uuid, page_sensitivity text, page_teamspace uuid, page_project uuid, mutation boolean, shared_project uuid
) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  teamspace_sensitivity text;
  compartment text;
  effective_sensitivity text:=page_sensitivity;
  compartments text[]:='{}';
  projects uuid[]:=CASE WHEN page_project IS NULL THEN '{}' ELSE ARRAY[page_project] END;
  department uuid;
BEGIN
  IF page_teamspace IS NOT NULL THEN
    SELECT t.sensitivity,g.compartment_key INTO teamspace_sensitivity,compartment
      FROM teamspaces t LEFT JOIN workspace_groups g
        ON g.id=t.workspace_group_id AND g.workspace_id=t.workspace_id AND g.status='active'
     WHERE t.id=page_teamspace AND t.workspace_id=w;
    IF NOT FOUND THEN RETURN false; END IF;
    IF sensitivity_rank(teamspace_sensitivity)>sensitivity_rank(effective_sensitivity) THEN
      effective_sensitivity:=teamspace_sensitivity;
    END IF;
    IF compartment IS NOT NULL THEN compartments:=ARRAY[compartment]; END IF;
  END IF;
  IF shared_project IS NOT NULL THEN
    SELECT p.department_id INTO department FROM workspace_projects p
      JOIN project_shared_scopes s ON s.project_id=p.id AND s.workspace_id=w AND s.status='active'
      WHERE p.id=shared_project AND p.workspace_id=w AND p.department_seed_source_project_id IS NULL
        AND (NOT mutation OR p.status='active');
    IF NOT FOUND OR NOT project_shared_audience_allows(shared_project,w) THEN RETURN false; END IF;
    IF department IS NOT NULL THEN
      IF page_project IS DISTINCT FROM shared_project OR page_teamspace IS NOT NULL THEN RETURN false; END IF;
      compartments:=ARRAY['team:'||department::text];
    END IF;
    compartments:=compartments || ('project:'||shared_project::text);
  END IF;
  RETURN member_operation_scope_allows(w,effective_sensitivity,compartments,mutation)
    AND agent_read_scope_allows(effective_sensitivity,
      ARRAY(SELECT k FROM unnest(compartments) k WHERE k NOT LIKE 'project:%'),projects)
    AND agent_visibility_allows(w,NULL,NULL)
    AND (NOT mutation OR agent_mutation_scope_allows(
      ARRAY(SELECT k FROM unnest(compartments) k WHERE k NOT LIKE 'project:%')));
EXCEPTION WHEN invalid_text_representation THEN RETURN false;
END $$;

-- saved_views has no label array. Replace 8397's blanket scalar refusal on
-- this table only with a canonical pair and the live two-label floor above.
DROP TRIGGER zzz_department_project_floor ON public.saved_views;
DROP TRIGGER saved_views_shared_project_guard ON public.saved_views;
CREATE OR REPLACE FUNCTION public.guard_saved_view_shared_project() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM workspace_projects p WHERE p.id IN (NEW.project_id,NEW.shared_project_id)
      AND p.department_id IS NOT NULL AND p.department_seed_source_project_id IS NULL
      AND (p.workspace_id IS DISTINCT FROM NEW.workspace_id OR NEW.teamspace_id IS NOT NULL
        OR NEW.shared_project_id IS DISTINCT FROM p.id OR NEW.project_id IS DISTINCT FROM p.id)) THEN
    RAISE EXCEPTION 'department_project_scope_required' USING ERRCODE='23514';
  END IF;
  IF NEW.shared_project_id IS NOT NULL AND NOT EXISTS (SELECT FROM project_shared_scopes s
       WHERE s.project_id=NEW.shared_project_id AND s.workspace_id=NEW.workspace_id) THEN
    IF TG_OP='UPDATE' THEN RAISE EXCEPTION 'project_placement_move_refused'; END IF;
    RAISE EXCEPTION 'project_not_found';
  END IF;
  IF TG_OP='UPDATE' AND NEW.shared_project_id IS DISTINCT FROM OLD.shared_project_id THEN
    -- Transaction marker is intent only. Recheck authority on BOTH audiences,
    -- including for embedded connections which may own the underlying table.
    IF nullif(current_setting('app.page_project_move',true),'') IS NULL
       OR current_setting('app.page_project_move',true) IS DISTINCT FROM current_setting('app.page_event_moved_id',true)
       OR OLD.workspace_id IS DISTINCT FROM NEW.workspace_id
       OR (OLD.shared_project_id IS NULL AND OLD.teamspace_id IS NULL)
       OR (NEW.shared_project_id IS NULL AND NEW.teamspace_id IS NULL)
       OR OLD.anchor_key IS NOT NULL
       OR (NEW.shared_project_id IS NOT NULL AND (NEW.teamspace_id IS NOT NULL
          OR NEW.project_id IS DISTINCT FROM NEW.shared_project_id OR EXISTS (
            SELECT FROM page_grants WHERE page_id=OLD.id AND principal_type IN ('published','link')
              AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now()))))
       OR saved_view_edit_operation_scope_allows(OLD.id) IS NOT TRUE
       OR saved_view_principal_boundary_allows(NEW.workspace_id,NEW.created_by,NEW.teamspace_id,
          NEW.clearance,NEW.project_id,NEW.shared_project_id) IS NOT TRUE
       OR saved_view_operation_scope_allows(NEW.workspace_id,NEW.clearance,NEW.teamspace_id,
          NEW.project_id,true,NEW.shared_project_id) IS NOT TRUE THEN
      RAISE EXCEPTION 'project_placement_move_refused';
    END IF;
  END IF;
  IF NEW.nest_parent_id IS NOT NULL AND (TG_OP='INSERT' OR NEW.nest_parent_id IS DISTINCT FROM OLD.nest_parent_id)
     AND EXISTS (SELECT FROM saved_views p WHERE p.id=NEW.nest_parent_id
       AND p.shared_project_id IS DISTINCT FROM NEW.shared_project_id) THEN
    RAISE EXCEPTION 'project_placement_move_refused';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER saved_views_shared_project_guard BEFORE INSERT OR UPDATE OF
  workspace_id,project_id,shared_project_id,teamspace_id,nest_parent_id ON public.saved_views
  FOR EACH ROW EXECUTE FUNCTION public.guard_saved_view_shared_project();

-- The root and its descendants are written separately. Check the final edges
-- outside caller RLS so an invisible descendant cannot be left behind.
CREATE FUNCTION public.check_page_collection_edges() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM saved_views p JOIN saved_views c ON c.nest_parent_id=p.id
      WHERE (p.id=NEW.id OR c.id=NEW.id) AND p.shared_project_id IS DISTINCT FROM c.shared_project_id) THEN
    RAISE EXCEPTION 'project_placement_move_refused';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER page_collection_edges AFTER UPDATE ON public.saved_views
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.shared_project_id IS DISTINCT FROM NEW.shared_project_id)
  EXECUTE FUNCTION public.check_page_collection_edges();
COMMIT;

-- Independent department Projects, never aliases of the legacy Project.
BEGIN;

CREATE FUNCTION public.native_department_project_member(p_workspace uuid,p_project uuid,p_kind text,p_principal uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp
AS $member$
 SELECT EXISTS(SELECT 1 FROM workspace_projects p
   JOIN workspace_groups g ON g.workspace_id=p.workspace_id AND g.id=p.department_id AND g.kind='team' AND g.status='active'
   JOIN workspaces w ON w.id=p.workspace_id AND w.department_read_v2 AND w.project_shared_spaces
   JOIN project_shared_scopes s ON s.workspace_id=p.workspace_id AND s.project_id=p.id AND s.status='active'
   WHERE p.workspace_id=p_workspace AND p.id=p_project AND p.department_seed_source_project_id IS NULL
   AND p_kind IN ('user','assistant')
   AND department_clearance_in(p_kind,p_principal,p.department_id) IS NOT NULL
   AND (p_kind<>'user' OR EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=p.workspace_id AND m.user_id=p_principal))
   AND project_member_live(p.id,p_kind,p_principal))
$member$;
REVOKE ALL ON FUNCTION public.native_department_project_member(uuid,uuid,text,uuid) FROM PUBLIC,app_user;

-- The existing policy helper remains the authority for old Projects. A native
-- department Project has no workspace-owner override of its active roster.
CREATE OR REPLACE FUNCTION public.project_shared_audience_allows(p_project uuid,w uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $audience$
 SELECT CASE WHEN EXISTS(SELECT 1 FROM workspace_projects p WHERE p.workspace_id=w AND p.id=p_project
                     AND p.department_id IS NOT NULL AND p.department_seed_source_project_id IS NULL)
   THEN native_department_project_member(w,p_project,'user',nullif(current_setting('app.current_user_id',true),'')::uuid)
     AND (nullif(current_setting('app.v2_assistant_id',true),'') IS NULL OR
          native_department_project_member(w,p_project,'assistant',nullif(current_setting('app.v2_assistant_id',true),'')::uuid))
   ELSE NOT EXISTS(SELECT 1 FROM project_shared_scopes s WHERE s.project_id=p_project)
     OR project_member_live(p_project,'user',nullif(current_setting('app.current_user_id',true),'')::uuid)
     OR EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=w AND m.role='owner'
        AND m.user_id=nullif(current_setting('app.current_user_id',true),'')::uuid) END
$audience$;
ALTER POLICY workspace_projects_shared_audience ON public.workspace_projects USING (
  CASE WHEN department_seed_source_project_id IS NOT NULL THEN public.department_project_browse_allows(workspace_id,id)
       ELSE public.project_shared_audience_allows(id,workspace_id) END
);
ALTER POLICY project_shared_scopes_department_seed_hidden ON public.project_shared_scopes USING (EXISTS (
  SELECT 1 FROM public.workspace_projects p WHERE p.workspace_id=project_shared_scopes.workspace_id
    AND p.id=project_shared_scopes.project_id AND p.department_seed_source_project_id IS NULL
));

-- Command authority only. Hold the scope and authority rows through the mutation. Never make a quarantined scope or its content
-- visible to registry, roster or content readers. Only a workspace owner
-- with permanent membership in the owning active department may use this.
CREATE FUNCTION public.native_project_quarantine_governance(w uuid,project uuid)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $recovery$
 SELECT EXISTS(SELECT FROM workspace_projects p
   JOIN workspaces ws ON ws.id=p.workspace_id AND ws.department_read_v2 AND ws.project_shared_spaces
   JOIN project_shared_scopes s ON s.project_id=p.id AND s.workspace_id=w AND s.status='quarantined'
   JOIN workspace_members m ON m.workspace_id=w AND m.role='owner'
   JOIN workspace_groups g ON g.id=p.department_id AND g.workspace_id=w AND g.kind='team' AND g.status='active'
   JOIN department_edges e ON e.workspace_id=w AND e.department_id=g.id AND e.principal_kind='user'
      AND e.user_id=m.user_id AND e.expires_at IS NULL
   WHERE p.workspace_id=w AND p.id=project AND p.department_seed_source_project_id IS NULL
     AND m.user_id=nullif(current_setting('app.current_user_id',true),'')::uuid
     AND nullif(current_setting('app.v2_assistant_id',true),'') IS NULL
   FOR UPDATE OF ws,s FOR SHARE OF p,g,m,e)
$recovery$;
REVOKE ALL ON FUNCTION public.native_project_quarantine_governance(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.native_project_quarantine_governance(uuid,uuid) TO app_user;

-- Only this workspace-bound quarantine command may discard obsolete owner
-- edges during recovery. Never activate here: status has its own audited CAS.
CREATE FUNCTION public.recover_native_quarantined_project(w uuid, project uuid, p_target uuid, reason text, expected bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $repair$
DECLARE actor uuid:=project_shared_actor(); target uuid:=coalesce(p_target,actor); department uuid;
  rev bigint; obsolete uuid[]; before_owners jsonb; already_owner boolean;
BEGIN
 IF NOT native_project_quarantine_governance(w,project) THEN RAISE EXCEPTION 'project_not_found'; END IF;
 IF nullif(btrim(reason),'') IS NULL THEN RAISE EXCEPTION 'project_recovery_reason_required'; END IF;
 SELECT p.department_id,s.revision INTO STRICT department,rev FROM workspace_projects p
   JOIN project_shared_scopes s ON s.workspace_id=p.workspace_id AND s.project_id=p.id
   WHERE p.workspace_id=w AND p.id=project;
 PERFORM 1 FROM workspace_members m JOIN department_edges e ON e.workspace_id=m.workspace_id AND e.user_id=m.user_id
   WHERE m.workspace_id=w AND m.user_id=target AND e.department_id=department AND e.principal_kind='user'
     AND e.expires_at IS NULL FOR SHARE OF m,e;
 IF NOT FOUND THEN RAISE EXCEPTION 'department_project_owner_requires_permanent_membership'; END IF;
 SELECT array_agg(o.user_id) INTO obsolete FROM project_shared_owners o WHERE o.workspace_id=w AND o.project_id=project
   AND NOT EXISTS (SELECT FROM workspace_members m JOIN department_edges e ON e.workspace_id=m.workspace_id AND e.user_id=m.user_id
     WHERE m.workspace_id=w AND m.user_id=o.user_id AND e.department_id=department AND e.principal_kind='user' AND e.expires_at IS NULL);
 SELECT EXISTS(SELECT FROM project_shared_owners WHERE project_id=project AND user_id=target) INTO already_owner;
 IF already_owner AND obsolete IS NULL THEN RETURN rev; END IF;
 PERFORM project_shared_check_revision(rev,expected);
 before_owners:=project_shared_owner_set(project);
 IF NOT already_owner THEN
   INSERT INTO project_shared_owners(workspace_id,project_id,user_id,added_by) VALUES(w,project,target,actor);
   UPDATE project_shared_members SET origin='recovery' WHERE project_id=project AND user_id=target AND origin='owner';
 END IF;
 DELETE FROM project_shared_owners WHERE workspace_id=w AND project_id=project AND user_id=ANY(obsolete);
 DELETE FROM project_shared_members WHERE workspace_id=w AND project_id=project AND user_id=ANY(obsolete);
 PERFORM project_shared_audit(w,project,actor,'recovered','user',target,jsonb_build_object('owners',before_owners),
   jsonb_build_object('owners',project_shared_owner_set(project),'removedMembers',coalesce(obsolete,'{}')),reason);
 RETURN project_shared_bump(project);
END
$repair$;
REVOKE ALL ON FUNCTION public.recover_native_quarantined_project(uuid,uuid,uuid,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.recover_native_quarantined_project(uuid,uuid,uuid,text,bigint) TO app_user;

-- Keep the shared Project commands and revision/audit machinery. The owning
-- Department is part of the namespace and a floor for governance as well.
DO $governance$
DECLARE
 target regprocedure:='public.project_shared_update_details(uuid,text,text,text,bigint)'::regprocedure;
 definition text:=pg_get_functiondef(target);
 marker text:='p.workspace_id = lk.workspace_id AND p.normalized_name = lower(v_name)';
 legacy_guard text:=marker||' AND p.department_id IS NULL';
BEGIN
 IF length(definition)-length(replace(definition,legacy_guard,''))<>length(legacy_guard) THEN
   RAISE EXCEPTION 'department_project_rename_guard_changed';END IF;
 EXECUTE replace(definition,legacy_guard,marker||' AND p.department_id IS NOT DISTINCT FROM (SELECT x.department_id FROM public.workspace_projects x WHERE x.id=p_project)');
END
$governance$;

CREATE FUNCTION public.guard_native_department_project_roster()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $roster$
DECLARE department uuid; edge record; k text; who uuid;
BEGIN
  SELECT p.department_id INTO department FROM workspace_projects p
  WHERE p.workspace_id=NEW.workspace_id AND p.id=NEW.project_id AND p.department_seed_source_project_id IS NULL;
  IF department IS NULL THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM workspace_groups g WHERE g.workspace_id=NEW.workspace_id AND g.id=department AND g.kind='team' AND g.status='active')
    THEN RAISE EXCEPTION 'department_project_department_unavailable'; END IF;
  IF TG_TABLE_NAME='project_shared_owners' THEN
    k:='user'; who:=NEW.user_id;
  ELSE k:=NEW.principal_kind; who:=coalesce(NEW.user_id,NEW.assistant_id); END IF;
  SELECT e.expires_at INTO edge FROM department_edges e WHERE e.workspace_id=NEW.workspace_id AND e.department_id=department
    AND e.principal_kind=k AND coalesce(e.user_id,e.assistant_id)=who AND (e.expires_at IS NULL OR e.expires_at>clock_timestamp()) FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'department_project_member_unavailable'; END IF;
  IF TG_TABLE_NAME='project_shared_owners' THEN
    IF edge.expires_at IS NOT NULL THEN RAISE EXCEPTION 'department_project_owner_requires_permanent_membership'; END IF;
  ELSE NEW.expires_at:=least(NEW.expires_at,edge.expires_at); END IF;
  RETURN NEW;
END
$roster$;
CREATE TRIGGER aa_department_project_roster BEFORE INSERT OR UPDATE ON public.project_shared_members
  FOR EACH ROW EXECUTE FUNCTION public.guard_native_department_project_roster();
CREATE TRIGGER aa_department_project_owner BEFORE INSERT OR UPDATE ON public.project_shared_owners
  FOR EACH ROW EXECUTE FUNCTION public.guard_native_department_project_roster();

-- Expiry is baked into Project edges at insertion. On Department contraction
-- remove non-owner roster entries and quarantine rather than leaving a departed
-- owner on an active scope or blocking Department revocation.
CREATE FUNCTION public.revoke_native_department_project_roster()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $revoke$
BEGIN
 IF TG_OP='UPDATE' THEN
  IF ROW(NEW.workspace_id,NEW.department_id,NEW.principal_kind,NEW.user_id,NEW.assistant_id)
    IS NOT DISTINCT FROM ROW(OLD.workspace_id,OLD.department_id,OLD.principal_kind,OLD.user_id,OLD.assistant_id)
   AND (NEW.expires_at IS NULL OR (OLD.expires_at IS NOT NULL AND NEW.expires_at>=OLD.expires_at)) THEN RETURN NEW; END IF;
 END IF;
 UPDATE project_shared_scopes s SET status='quarantined',revision=revision+1
  FROM workspace_projects p,project_shared_owners o
  WHERE p.workspace_id=OLD.workspace_id AND p.department_id=OLD.department_id AND p.department_seed_source_project_id IS NULL
    AND s.workspace_id=p.workspace_id AND s.project_id=p.id AND s.status='active'
    AND o.workspace_id=p.workspace_id AND o.project_id=p.id AND o.user_id=OLD.user_id;
 DELETE FROM project_shared_members m USING workspace_projects p
  WHERE p.workspace_id=OLD.workspace_id AND p.department_id=OLD.department_id AND p.department_seed_source_project_id IS NULL
    AND m.workspace_id=p.workspace_id AND m.project_id=p.id AND m.principal_kind=OLD.principal_kind
    AND coalesce(m.user_id,m.assistant_id)=coalesce(OLD.user_id,OLD.assistant_id)
    AND NOT EXISTS(SELECT 1 FROM project_shared_owners o WHERE o.workspace_id=m.workspace_id AND o.project_id=m.project_id AND o.user_id=m.user_id);
 RETURN NULL;
END
$revoke$;
CREATE TRIGGER department_project_roster_revocation AFTER DELETE OR UPDATE ON public.department_edges
  FOR EACH ROW EXECUTE FUNCTION public.revoke_native_department_project_roster();

CREATE FUNCTION public.guard_native_department_project_scope()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $scope$
BEGIN
 IF NEW.status='active' AND EXISTS(
  SELECT 1 FROM workspace_projects p JOIN project_shared_owners o ON o.workspace_id=p.workspace_id AND o.project_id=p.id
  WHERE p.workspace_id=NEW.workspace_id AND p.id=NEW.project_id AND p.department_id IS NOT NULL AND p.department_seed_source_project_id IS NULL
  AND NOT EXISTS(SELECT 1 FROM department_edges e WHERE e.workspace_id=p.workspace_id AND e.department_id=p.department_id
      AND e.principal_kind='user' AND e.user_id=o.user_id AND e.expires_at IS NULL)
 ) THEN RAISE EXCEPTION 'department_project_owner_requires_permanent_membership'; END IF;
 RETURN NEW;
END
$scope$;
CREATE TRIGGER native_department_project_scope_activation BEFORE INSERT OR UPDATE ON public.project_shared_scopes
  FOR EACH ROW EXECUTE FUNCTION public.guard_native_department_project_scope();

-- Older RLS grant maps include a workspace-owner oversight lane for legacy
-- shared Projects. Compose a restrictive policy on the scoped row families so
-- that lane cannot reveal native Project content. All existing clearance,
-- private-row and binding policies still have to pass as well.
CREATE FUNCTION public.native_department_project_read_floor(w uuid,labels text[])
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $read$
 SELECT NOT EXISTS (
  SELECT 1 FROM unnest(labels) label JOIN workspace_projects p ON p.id::text=substr(label,9)
  WHERE label LIKE 'project:%' AND p.workspace_id=w AND p.department_id IS NOT NULL
    AND p.department_seed_source_project_id IS NULL
    AND NOT public.project_shared_audience_allows(p.id,w)
 )
$read$;
REVOKE ALL ON FUNCTION public.native_department_project_read_floor(uuid,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.native_department_project_read_floor(uuid,text[]) TO app_user;

-- Ordinary data readers already enforce department labels. Refuse a write
-- that cites a native department Project without both its Project label and
-- Department floor instead of allowing older writers to misclassify content.
CREATE FUNCTION public.guard_native_department_project_floor()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $floor$
DECLARE j jsonb:=to_jsonb(NEW); w uuid:=(j->>'workspace_id')::uuid; p record; labels jsonb; previous jsonb:='[]';
BEGIN
 labels:=coalesce(nullif(j->'compartments','null'),nullif(j->'context_compartments','null'),nullif(j->'required_compartments','null'),'[]');
 IF TG_OP='UPDATE' THEN
  previous:=coalesce(nullif(to_jsonb(OLD)->'compartments','null'),nullif(to_jsonb(OLD)->'context_compartments','null'),
    nullif(to_jsonb(OLD)->'required_compartments','null'),'[]');
 END IF;
 FOR p IN SELECT x.id,x.workspace_id,x.department_id FROM workspace_projects x
    WHERE x.department_id IS NOT NULL AND x.department_seed_source_project_id IS NULL
      AND (labels ? ('project:'||x.id::text) OR previous ? ('project:'||x.id::text) OR coalesce(j->'project_ids','[]') ? x.id::text
        OR coalesce(j->'context_project_ids','[]') ? x.id::text
        OR x.id::text IN (j->>'context_project_id',j->>'shared_project_id',j->>'project_id'))
 LOOP
  IF p.workspace_id IS DISTINCT FROM w OR NOT (labels ? ('project:'||p.id::text) AND labels ? ('team:'||p.department_id::text))
    OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(labels) l(label)
       WHERE (l.label LIKE 'team:%' AND l.label<>'team:'||p.department_id::text)
          OR (l.label LIKE 'project:%' AND l.label<>'project:'||p.id::text)) THEN
    RAISE EXCEPTION 'department_project_scope_required' USING ERRCODE='23514';
  END IF;
 END LOOP;
 RETURN NEW;
END
$floor$;
DO $floors$
DECLARE target record;
BEGIN
 FOR target IN SELECT c.relname,c.relrowsecurity,
  (SELECT a.attname FROM pg_attribute a WHERE a.attrelid=c.oid AND NOT a.attisdropped
     AND a.atttypid='text[]'::regtype AND a.attname IN ('compartments','context_compartments','required_compartments')
     ORDER BY array_position(ARRAY['compartments','context_compartments','required_compartments']::name[],a.attname) LIMIT 1) AS labels
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='public' AND c.relkind IN('r','p') AND NOT c.relispartition
     AND EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attname='workspace_id' AND a.atttypid='uuid'::regtype AND NOT a.attisdropped)
     AND EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND NOT a.attisdropped
       AND ((a.attname IN ('compartments','context_compartments','required_compartments') AND a.atttypid='text[]'::regtype)
       OR (a.attname IN ('context_project_id','shared_project_id') AND a.atttypid='uuid'::regtype)))
 LOOP
  EXECUTE format('CREATE TRIGGER zzz_department_project_floor BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.guard_native_department_project_floor()',target.relname);
  IF target.relrowsecurity AND target.labels IS NOT NULL THEN
    EXECUTE format('CREATE POLICY native_department_project_content_floor ON public.%I AS RESTRICTIVE FOR ALL TO app_user USING (public.native_department_project_read_floor(workspace_id,%I)) WITH CHECK (public.native_department_project_read_floor(workspace_id,%I))',target.relname,target.labels,target.labels);
  END IF;
 END LOOP;
END
$floors$;

CREATE FUNCTION public.provision_owned_workspace_department_projects(p_workspace uuid,p_owner uuid)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp SET row_security=off AS $provision$
DECLARE pair record; created uuid; steward uuid; total integer:=0;
BEGIN
 PERFORM 1 FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=p_owner AND m.role='owner'
 WHERE w.id=p_workspace AND w.owner_user_id=p_owner AND w.department_read_v2 AND w.project_shared_spaces FOR UPDATE OF w FOR SHARE OF m;
 IF NOT FOUND THEN RAISE EXCEPTION 'owned_workspace_project_focus_target_mismatch'; END IF;
 IF EXISTS(SELECT 1 FROM owned_workspace_department_project_cutovers c WHERE c.workspace_id=p_workspace) THEN RETURN 0; END IF;
 IF NOT EXISTS (SELECT 1 FROM owned_workspace_project_focus_cleanup c WHERE c.workspace_id=p_workspace AND detached_tasks IS NOT NULL
   AND retained_project_tasks=0 AND retained_project_chats=0) THEN RAISE EXCEPTION 'department_project_cutover_has_retained_web_chats_or_tasks'; END IF;
 FOR pair IN SELECT p.id AS source,p.name,p.normalized_name,p.description,p.icon,d.id AS department
  FROM workspace_projects p CROSS JOIN workspace_groups d WHERE p.workspace_id=p_workspace AND p.department_id IS NULL AND p.status='active'
    AND d.workspace_id=p_workspace AND d.kind='team' AND d.status='active' ORDER BY p.id,d.id
 LOOP
  IF EXISTS(SELECT 1 FROM workspace_projects p WHERE p.workspace_id=p_workspace AND p.department_id=pair.department
    AND p.normalized_name=pair.normalized_name) THEN RAISE EXCEPTION 'department_project_destination_name_collision'; END IF;
  SELECT o.user_id INTO steward FROM department_owners o JOIN department_edges e ON e.workspace_id=o.workspace_id
    AND e.department_id=o.department_id AND e.principal_kind='user' AND e.user_id=o.user_id AND e.expires_at IS NULL
    JOIN workspace_members m ON m.workspace_id=o.workspace_id AND m.user_id=o.user_id
    WHERE o.workspace_id=p_workspace AND o.department_id=pair.department ORDER BY o.user_id LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'department_project_no_eligible_owner'; END IF;
  INSERT INTO workspace_projects (workspace_id,department_id,name,normalized_name,description,icon,created_by)
    VALUES(p_workspace,pair.department,pair.name,pair.normalized_name,NULL,pair.icon,steward) RETURNING id INTO created;
  INSERT INTO project_shared_scopes (workspace_id,project_id,status,origin,created_by)
    VALUES(p_workspace,created,'active','created',steward);
  INSERT INTO project_shared_owners (workspace_id,project_id,user_id,added_by) VALUES(p_workspace,created,steward,p_owner);
  WITH source_roster AS (
   SELECT m.principal_kind,m.user_id,m.assistant_id,m.expires_at FROM project_shared_members m
     JOIN project_shared_scopes s ON s.workspace_id=m.workspace_id AND s.project_id=m.project_id AND s.status='active'
     WHERE m.workspace_id=p_workspace AND m.project_id=pair.source
   UNION ALL
   SELECT 'user',m.user_id,NULL,NULL FROM workspace_project_members m
     WHERE m.project_id=pair.source AND NOT EXISTS(SELECT 1 FROM project_shared_scopes s WHERE s.project_id=pair.source)
   UNION ALL
   SELECT 'assistant',NULL,g.assistant_id,NULL FROM assistant_project_grants g
     WHERE g.project_id=pair.source AND NOT EXISTS(SELECT 1 FROM project_shared_scopes s WHERE s.project_id=pair.source)
  )
  INSERT INTO project_shared_members (workspace_id,project_id,principal_kind,user_id,assistant_id,expires_at,origin,added_by)
   SELECT p_workspace,created,m.principal_kind,m.user_id,m.assistant_id,least(m.expires_at,e.expires_at),'converted',p_owner
   FROM source_roster m JOIN department_edges e ON e.workspace_id=p_workspace AND e.department_id=pair.department
      AND e.principal_kind=m.principal_kind AND coalesce(e.user_id,e.assistant_id)=coalesce(m.user_id,m.assistant_id)
   WHERE (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
     AND (e.expires_at IS NULL OR e.expires_at>clock_timestamp()) ON CONFLICT DO NOTHING;
  INSERT INTO public.owned_workspace_project_provision_receipts(workspace_id,source_id,department_id,destination_id)
    VALUES (p_workspace,pair.source,pair.department,created);
  total:=total+1;
 END LOOP;
 RETURN total;
END
$provision$;
-- Native Project creation accepts an explicit department and never guesses a
-- parent from the actor's defaults. Existing unscoped create is refused by the
-- post-cutover trigger for the migrated workspace only.
CREATE FUNCTION public.create_native_department_project(p_workspace uuid,p_department uuid,p_name text,
  p_description text,p_icon text,p_users uuid[],p_assistants uuid[])
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $create$
DECLARE actor uuid:=nullif(current_setting('app.current_user_id',true),'')::uuid;
 created uuid; name text:=btrim(p_name); who uuid;
BEGIN
 PERFORM 1 FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=actor
   AND m.role IN('owner','admin') WHERE w.id=p_workspace AND w.department_read_v2 AND w.project_shared_spaces
   AND EXISTS(SELECT FROM owned_workspace_department_project_cutovers c WHERE c.workspace_id=w.id) FOR UPDATE OF w;
 IF NOT FOUND THEN RAISE EXCEPTION 'project_create_not_allowed';END IF;
 IF name IS NULL OR length(name) NOT BETWEEN 1 AND 200 OR cardinality(p_users)>200 OR cardinality(p_assistants)>50 THEN
   RAISE EXCEPTION 'project_name_invalid';END IF;
 IF NOT EXISTS(SELECT 1 FROM workspace_groups d JOIN department_edges e ON e.workspace_id=d.workspace_id AND e.department_id=d.id
    WHERE d.workspace_id=p_workspace AND d.id=p_department AND d.kind='team' AND d.status='active'
      AND e.principal_kind='user' AND e.user_id=actor AND e.expires_at IS NULL) THEN
   RAISE EXCEPTION 'department_project_owner_requires_permanent_membership';END IF;
 FOREACH who IN ARRAY coalesce(p_users,'{}') LOOP PERFORM project_shared_check_principal(p_workspace,'user',who,actor); END LOOP;
 FOREACH who IN ARRAY coalesce(p_assistants,'{}') LOOP PERFORM project_shared_check_principal(p_workspace,'assistant',who,actor); END LOOP;
 INSERT INTO workspace_projects(workspace_id,department_id,name,normalized_name,description,icon,created_by)
   VALUES(p_workspace,p_department,name,lower(name),p_description,p_icon,actor) RETURNING id INTO created;
 INSERT INTO project_shared_scopes(workspace_id,project_id,status,origin,created_by) VALUES(p_workspace,created,'active','created',actor);
 INSERT INTO project_shared_owners(workspace_id,project_id,user_id,added_by) VALUES(p_workspace,created,actor,actor);
 INSERT INTO project_shared_members(workspace_id,project_id,principal_kind,user_id,origin,added_by)
   SELECT p_workspace,created,'user',u,'invited',actor FROM unnest(coalesce(p_users,'{}')) u WHERE u<>actor ON CONFLICT DO NOTHING;
 INSERT INTO project_shared_members(workspace_id,project_id,principal_kind,assistant_id,origin,added_by)
   SELECT p_workspace,created,'assistant',a,'invited',actor FROM unnest(coalesce(p_assistants,'{}')) a ON CONFLICT DO NOTHING;
 RETURN created;
END
$create$;
REVOKE ALL ON FUNCTION public.create_native_department_project(uuid,uuid,text,text,text,uuid[],uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_native_department_project(uuid,uuid,text,text,text,uuid[],uuid[]) TO app_user;

-- The cutover mode must not depend on how many Projects this actor can see.
CREATE FUNCTION public.workspace_uses_department_projects(p_workspace uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $mode$
 SELECT EXISTS(SELECT 1 FROM owned_workspace_department_project_cutovers c JOIN workspace_members m ON m.workspace_id=c.workspace_id
    WHERE c.workspace_id=p_workspace AND m.user_id=nullif(current_setting('app.current_user_id',true),'')::uuid)
$mode$;
REVOKE ALL ON FUNCTION public.workspace_uses_department_projects(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_uses_department_projects(uuid) TO app_user;

CREATE FUNCTION public.require_native_department_project_capability()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $mode$
BEGIN
 IF (NOT NEW.project_shared_spaces OR NOT NEW.department_read_v2) AND EXISTS (
   SELECT 1 FROM owned_workspace_department_project_cutovers c WHERE c.workspace_id=NEW.id
 ) THEN RAISE EXCEPTION 'department_project_capability_required'; END IF;
 RETURN NEW;
END
$mode$;
CREATE TRIGGER require_native_department_project_capability BEFORE UPDATE OF project_shared_spaces,department_read_v2 ON public.workspaces
 FOR EACH ROW EXECUTE FUNCTION public.require_native_department_project_capability();
REVOKE ALL ON FUNCTION public.require_native_department_project_capability() FROM PUBLIC,app_user;

REVOKE ALL ON FUNCTION public.guard_native_department_project_roster(),public.revoke_native_department_project_roster(),
   public.guard_native_department_project_scope(),public.guard_native_department_project_floor(),
   public.provision_owned_workspace_department_projects(uuid,uuid) FROM PUBLIC,app_user;
COMMIT;

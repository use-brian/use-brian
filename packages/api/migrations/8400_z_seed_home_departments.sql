-- Sort before 8401 so a legacy Project always has a real destination. The
-- migrator also installs missing files when upgrading an earlier 8401 build.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30min';
SET LOCAL row_security = off;
LOCK TABLE public.workspaces, public.workspace_groups IN SHARE ROW EXCLUSIVE MODE;
DO $home$
DECLARE w record; department uuid; team_key text; label text; suffix integer;
BEGIN
  FOR w IN SELECT id, owner_user_id FROM public.workspaces ws WHERE NOT EXISTS (
    SELECT FROM public.workspace_groups d WHERE d.workspace_id=ws.id AND d.kind='team' AND d.status='active'
  ) ORDER BY id LOOP
    PERFORM 1 FROM public.workspace_members WHERE workspace_id=w.id AND user_id=w.owner_user_id AND role='owner' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Home department blocked for workspace %: owner membership missing', w.id; END IF;
    -- Never reuse an archived department or its identity. Choose a fresh name
    -- and key together, including when a non-team group is already named Home.
    suffix := 1; team_key := 'home'; label := 'Home';
    WHILE EXISTS (SELECT FROM public.workspace_groups WHERE workspace_id=w.id AND (key=team_key OR lower(name)=lower(label))) LOOP
      suffix := suffix+1; team_key := 'home-'||suffix; label := 'Home ('||suffix||')';
    END LOOP;
    department := gen_random_uuid();
    -- Same backing records as createTeam. Ordinary triggers seed the creator's
    -- permanent owner edge and the workspace primary; no other humans are added.
    INSERT INTO public.workspace_groups(id,workspace_id,name,kind,key,compartment_key,created_by)
      VALUES(department,w.id,label,'team',team_key,'team:'||department,w.owner_user_id);
    INSERT INTO public.workspace_compartments(workspace_id,key,label,created_by,managed_by,managed_ref_id)
      VALUES(w.id,'team:'||department,label,w.owner_user_id,'team',department);
    INSERT INTO public.workspace_group_compartment_grants(group_id,compartment_key,granted_by_user_id)
      VALUES(department,'team:'||department,w.owner_user_id);
    INSERT INTO public.workspace_group_members(group_id,user_id) VALUES(department,w.owner_user_id) ON CONFLICT DO NOTHING;
  END LOOP;
END
$home$;
COMMIT;

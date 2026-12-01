-- [COMP:api/workflow-input-evidence] Prove a workspace file has no Page ancestry at its root.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;

DO $file_page_ancestry$
DECLARE
 guard pg_proc;
 page_walk pg_proc;
 lineage pg_proc;
 lineage_template text;
 marker constant text:=' FOR source IN SELECT value FROM jsonb_array_elements(read_resource_page_dependencies(w,k,i,v)) LOOP';
 shortcut text;
 search_config constant text[]:=ARRAY['search_path=pg_catalog, public, pg_temp'];
BEGIN
 SELECT * INTO guard FROM pg_proc WHERE oid=to_regprocedure('public.derived_page_scope_visible(uuid,text,uuid,text)');
 SELECT * INTO page_walk FROM pg_proc WHERE oid=to_regprocedure('public.read_resource_page_dependencies(uuid,text,uuid,text)');
 SELECT * INTO lineage FROM pg_proc WHERE oid=to_regprocedure('public.application_scope_lineage(uuid,text[],uuid[],text[])');
 lineage_template:=regexp_replace(lineage.prosrc,$pin$[(][0-9]+::oid,'[0-9a-f]{64}'::text[)]$pin$,
  format('(0::oid,%L::text)',repeat('0',64)),'g');
 -- 8359 dispatches a workspace_file root only through application_scope_source_edges.
 -- The Page walk visits only Page nodes, so a file root with no edges needs no walk.
 -- Leave other installed definitions on their full reader.
 IF encode(sha256(convert_to(guard.prosrc,'UTF8')),'hex') IS DISTINCT FROM '4e639aa728666e9b5b8d86f4ea3aef8af2360d94fa362f124290271df90772b0'
  OR encode(sha256(convert_to(page_walk.prosrc,'UTF8')),'hex') IS DISTINCT FROM 'd274ecd7383a04fce33a8b8a579f9db21e9538dd8e33fb455b010fce86b49646'
  OR encode(sha256(convert_to(lineage_template,'UTF8')),'hex') IS DISTINCT FROM 'fbc61c3e7cf914ae682b9670fb0e7bdaa7ad41987a0faeaf581dd958e5f2c948'
  OR page_walk.proowner IS DISTINCT FROM guard.proowner OR lineage.proowner IS DISTINCT FROM guard.proowner
  OR page_walk.proconfig IS DISTINCT FROM search_config OR lineage.proconfig IS DISTINCT FROM search_config
  OR page_walk.prosecdef IS NOT TRUE OR lineage.prosecdef IS NOT TRUE
  OR page_walk.prolang IS DISTINCT FROM lineage.prolang
  OR NOT EXISTS(SELECT 1 FROM pg_language WHERE oid=lineage.prolang AND lanname='plpgsql')
 THEN RETURN; END IF;

 shortcut:=format($shortcut$
 IF w IS NOT NULL AND k='workspace_file' AND i IS NOT NULL AND v IS NOT NULL THEN
  DECLARE
   leaf boolean;
   edge_snapshot text;
   current_snapshot text;
  BEGIN
   SELECT CASE
    WHEN (SELECT count(*)=2 AND bool_and(p.proowner=current_user::regrole
     AND p.prolang=(SELECT oid FROM pg_catalog.pg_language WHERE lanname='plpgsql')
     AND pg_catalog.has_function_privilege(p.oid,'EXECUTE')
     AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
      (pg_catalog.to_jsonb(p)-ARRAY['oid','pronamespace','proowner','prolang','proacl'])::text,'UTF8')),'hex')=reviewed.fingerprint)
     FROM (VALUES
      ('public.read_resource_page_dependencies(uuid,text,uuid,text)',%L),
      ('public.application_scope_lineage(uuid,text[],uuid[],text[])',%L)
     ) reviewed(signature,fingerprint) JOIN pg_catalog.pg_proc p ON p.oid=pg_catalog.to_regprocedure(reviewed.signature))
    AND EXISTS(SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid=pg_catalog.to_regprocedure('public.application_scope_source_edges(uuid,text,uuid,text)')
      AND p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog, public, pg_temp'])
    THEN NOT EXISTS(SELECT 1 FROM public.application_scope_source_edges(w,k,i,v))
    ELSE false
   END,
    pg_catalog.pg_current_snapshot()::text INTO leaf,edge_snapshot;
   IF leaf THEN
    -- Keep the canonical walk's fresh snapshot check around the volatile dispatcher.
    SELECT pg_catalog.pg_current_snapshot()::text INTO current_snapshot
    FROM pg_catalog.pg_namespace WHERE nspname='pg_catalog';
    IF edge_snapshot=current_snapshot THEN RETURN true; END IF;
   END IF;
  END;
 END IF;
$shortcut$,
 encode(sha256(convert_to((to_jsonb(page_walk)-ARRAY['oid','pronamespace','proowner','prolang','proacl'])::text,'UTF8')),'hex'),
 encode(sha256(convert_to((to_jsonb(lineage)-ARRAY['oid','pronamespace','proowner','prolang','proacl'])::text,'UTF8')),'hex'));
 EXECUTE replace(pg_get_functiondef(guard.oid),guard.prosrc,replace(guard.prosrc,marker,shortcut||marker));
END $file_page_ancestry$;

COMMIT;

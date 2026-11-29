-- [COMP:api/office-pdf-sessions] Recorded private PDF outputs remain owner-readable.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;

-- The durable-anchor predicate deliberately rejects session-mode roots. Using
-- it for every canonical file made PDF snapshots unreadable and hid a freshly
-- exported PDF as soon as its release record was inserted. Keep the existing
-- durable path unchanged; PDF sessions use their current private-owner gate,
-- including source validity, holds, clearance/context and the original expiry.
DO $pdf_canonical_files$
DECLARE original pg_proc; changed text; before_text text; after_text text;
BEGIN
 SELECT * INTO STRICT original FROM pg_proc
  WHERE oid='public.office_canonical_file_scope_allows(uuid)'::regprocedure;
 IF encode(sha256(convert_to(original.prosrc,'UTF8')),'hex')
  <>'2a13050c738272dc4ee17fc52072ba600a190d388dce2386db2976230a9a4d57' THEN
  RAISE EXCEPTION 'pdf_canonical_file_visibility_predecessor_changed';
 END IF;
 before_text:=$before$NOT office_anchor_file_scope_allows(a.workspace_id,'/office/anchors/'||a.id::text||'/scope',false)$before$;
 after_text:=$after$NOT coalesce(CASE WHEN a.mode='session' THEN
   a.family='pdf' AND a.default_workspace_role='deny'
   AND a.owner_user_id=nullif(current_setting('app.current_user_id',true),'')::uuid
   AND a.lifecycle_state='active' AND now()<a.expires_at
   AND office_artifact_scope_allows(a.id,a.workspace_id,false)
  ELSE office_anchor_file_scope_allows(a.workspace_id,'/office/anchors/'||a.id::text||'/scope',false)
  END,false)$after$;
 IF cardinality(string_to_array(original.prosrc,before_text))<>2 THEN
  RAISE EXCEPTION 'pdf_canonical_file_visibility_anchor_changed';
 END IF;
 changed:=replace(original.prosrc,before_text,after_text);
 EXECUTE replace(pg_get_functiondef(original.oid),original.prosrc,changed);
END $pdf_canonical_files$;

COMMIT;

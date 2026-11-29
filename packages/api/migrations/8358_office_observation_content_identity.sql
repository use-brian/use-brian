-- [COMP:api/office-access] Keep captured Office content identities immutable.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;

-- Content edits do not change an observation's admission policy. Returning the
-- live head here invalidates every earlier read in an inspect -> revise ->
-- inspect chat turn when its authorized revision completes before publication.
-- Keep the captured content version; all current principal, policy and held
-- checks remain unchanged, including permanent invalidation on access changes.
DO $office_observation_identity$
DECLARE original pg_proc; changed text; before_text text; after_text text;
BEGIN
 SELECT * INTO STRICT original FROM pg_proc
  WHERE oid='public.read_office_observation(uuid,uuid)'::regprocedure;
 IF encode(sha256(convert_to(original.prosrc,'UTF8')),'hex')
   <>'a00dccd45dd9cb774dbd74b780ffb43a246e95f47cf7cb8f7f821ce4e6964f21' THEN
  RAISE EXCEPTION 'office_observation_content_identity_predecessor_changed';
 END IF;
 before_text:=$before$'version',artifact.head_version::text||':'||coalesce(artifact.head_version_id::text,'')||':'||artifact.title||':'||coalesce((SELECT canonical_hash FROM office_collab_documents WHERE artifact_id=artifact.id),'')$before$;
 after_text:=$after$'version',observation.content_version$after$;
 IF cardinality(string_to_array(original.prosrc,before_text))<>2 THEN
  RAISE EXCEPTION 'office_observation_content_identity_anchor_changed';
 END IF;
 changed:=replace(original.prosrc,before_text,after_text);
 EXECUTE replace(pg_get_functiondef(original.oid),original.prosrc,changed);
END $office_observation_identity$;

COMMIT;

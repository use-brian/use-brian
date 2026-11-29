-- [COMP:api/office-pdf-sessions] Embedding maintenance is not PDF source drift.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;

-- Keep source content, file pointers, metadata, ownership, classification,
-- context, lifetime and scope_version in the proof. These excluded fields are
-- embedding-worker output (content_hash hashes embedding text, not PDF bytes)
-- and the generic row-update clock. PDF bytes have a separate SHA-256 proof.
CREATE FUNCTION public.pdf_intake_source_version(source_row jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path=pg_catalog,public,pg_temp
AS $$
 SELECT 'pdf-source-v2:'||encode(sha256(convert_to((source_row-ARRAY[
  'embedding','embedding_model_id','embedding_updated_at','embedding_failed_at',
  'embedding_failure_reason','content_hash','updated_at'
 ])::text,'UTF8')),'hex')
$$;

-- Keep the current authorization and permanent-hold checks unchanged. Legacy
-- admissions retain their original full-row proof: do not rebind or revive a
-- session whose source already drifted. New captures use the versioned proof.
DO $pdf_source_identity$
DECLARE original pg_proc; changed text; before_text text; after_text text;
BEGIN
 SELECT * INTO STRICT original FROM pg_proc
  WHERE oid='public.pdf_intake_sources_current(uuid)'::regprocedure;
 IF encode(sha256(convert_to(original.prosrc,'UTF8')),'hex')
   <>'fbea4a012e715d038baccddbf7fbea69457ae8af471edfcc2a2e916e1502299a' THEN
  RAISE EXCEPTION 'pdf_source_identity_predecessor_changed';
 END IF;
 before_text:=$before$encode(sha256(convert_to(current_row::text,'UTF8')),'hex')$before$;
 after_text:=$after$(CASE WHEN starts_with(expected->>'version','pdf-source-v2:')
   THEN public.pdf_intake_source_version(current_row)
   ELSE encode(sha256(convert_to(current_row::text,'UTF8')),'hex') END)$after$;
 IF cardinality(string_to_array(original.prosrc,before_text))<>2 THEN
  RAISE EXCEPTION 'pdf_source_identity_anchor_changed';
 END IF;
 changed:=replace(original.prosrc,before_text,after_text);
 EXECUTE replace(pg_get_functiondef(original.oid),original.prosrc,changed);
END $pdf_source_identity$;

COMMIT;

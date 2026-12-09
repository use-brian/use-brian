-- [COMP:api/turn-kernel] Read the dialogue projection under the retained caller.
-- Raw session_messages rows have a different audience from their visible text.
BEGIN;

CREATE FUNCTION public.read_conversation_dialogue_text(
  w uuid, sid uuid, ids uuid[], sequences integer[], digests text[]
) RETURNS TABLE(id uuid, role text, sequence integer, body text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $dialogue$
DECLARE
  actor uuid := nullif(current_setting('app.current_user_id', true), '')::uuid;
  envelope public.conversation_envelopes;
BEGIN
  -- An eight-position history page can also contain one independently addressed quote.
  IF actor IS NULL OR cardinality(ids) NOT BETWEEN 1 AND 9
    OR cardinality(sequences) IS DISTINCT FROM cardinality(ids)
    OR cardinality(digests) IS DISTINCT FROM cardinality(ids)
    OR EXISTS (SELECT FROM pg_roles r JOIN pg_class c ON c.oid='public.session_messages'::regclass
      WHERE r.rolname=session_user AND (r.rolsuper OR r.rolbypassrls OR pg_has_role(r.oid,c.relowner,'USAGE')))
    OR public.conversation_rls_session_current(sid) IS NOT TRUE
    OR public.session_recording_read_allowed(sid) IS NOT TRUE
    OR public.session_project_labels_allowed(sid,false) IS NOT TRUE
  THEN RETURN; END IF;

  SELECT e.* INTO envelope FROM public.conversation_envelopes e WHERE e.workspace_id=w AND e.session_id=sid;
  IF NOT FOUND THEN RETURN; END IF;

  RETURN QUERY
    WITH slots AS MATERIALIZED (
      SELECT * FROM unnest(ids,sequences,digests) AS slot(message_id,seq,digest) WHERE seq>0
    )
    -- Historical attachment bodies were inserted verbatim, so a closing
    -- marker inside a file cannot establish where authored text resumes.
    SELECT m.id, m.role::text, m.sequence_num,
      nullif(btrim(regexp_replace(dialogue.text, '<attached_file.*$', '', 'is')), '')
    FROM slots
    CROSS JOIN LATERAL public.conversation_record_rows(envelope,slots.seq-1,slots.seq,false,actor,false) m
    CROSS JOIN LATERAL (SELECT CASE jsonb_typeof(m.content)
      WHEN 'string' THEN m.content#>>'{}'
      WHEN 'array' THEN (SELECT string_agg(block->>'text', E'\n' ORDER BY ord)
        FROM jsonb_array_elements(m.content) WITH ORDINALITY AS b(block,ord)
        WHERE block->>'type'='text' AND jsonb_typeof(block->'text')='string')
    END AS text) dialogue
    WHERE m.id=slots.message_id AND m.workspace_id=w AND octet_length(m.content::text)<=16384
      AND encode(sha256(convert_to(m.content::text,'UTF8')),'hex')=slots.digest
      AND NOT jsonb_path_exists(m.content,'$[*] ? (@.type == "tool_use" || @.type == "tool_result" || @.type == "host_observation")')
      AND public.workflow_evidence_envelope_visible(w,jsonb_build_object('workspaceId',m.workspace_id,
        'userId',m.user_id,'assistantId',m.assistant_id,'sensitivity',m.sensitivity,
        'compartments',m.compartments,'projectIds',m.project_ids));
END
$dialogue$;

REVOKE ALL ON FUNCTION public.read_conversation_dialogue_text(uuid,uuid,uuid[],integer[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.read_conversation_dialogue_text(uuid,uuid,uuid[],integer[],text[]) TO app_user;

COMMIT;

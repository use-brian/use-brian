-- [COMP:api/application-persistence] Bounded point observations for recent
-- dialogue. The full conversation query still observes its entire collection.
BEGIN;

-- Identify visible dialogue shapes without returning content or identities.
CREATE FUNCTION public.recent_native_dialogue_content(content jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT CASE jsonb_typeof(content)
    WHEN 'string' THEN btrim(content #>> '{}') <> ''
    WHEN 'array' THEN jsonb_path_exists(content,'$[*] ? (@.type == "text" && @.text.type() == "string" && @.text != "")')
      AND NOT jsonb_path_exists(content,'$[*] ? (@.type == "tool_use" || @.type == "tool_result" || @.type == "host_observation")')
    ELSE false END
$$;

CREATE FUNCTION public.capture_recent_native_dialogue(
  w uuid, s uuid, first_sequence integer, last_sequence integer, ids uuid[], versions text[], addressed_only boolean
) RETURNS TABLE(id uuid, sequence integer, point jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  actor uuid := nullif(current_setting('app.current_user_id',true),'')::uuid;
  origin constant jsonb := '{"kind":"native","moduleKey":"native"}';
  fields constant text[] := ARRAY['channelMessageId','content','createdAt','id','role','senderAssistantId','senderUserId','sequenceNum'];
  parent jsonb;
  bounds jsonb;
  audience_user text;
  assistants jsonb;
  candidate record;
  envelope jsonb;
BEGIN
  IF actor IS NULL OR first_sequence IS NULL OR last_sequence IS NULL OR first_sequence < 1
    OR last_sequence < first_sequence OR last_sequence-first_sequence >= 8
    OR addressed_only IS NULL OR ids IS NULL OR versions IS NULL OR cardinality(ids) > 8 OR cardinality(ids) <> cardinality(versions)
    OR EXISTS(SELECT 1 FROM pg_roles r JOIN pg_class c ON c.oid='public.session_messages'::regclass
      WHERE r.rolname=session_user AND (r.rolsuper OR r.rolbypassrls OR pg_has_role(r.oid,c.relowner,'USAGE')))
  THEN RAISE EXCEPTION 'access_unavailable' USING ERRCODE='42501'; END IF;

  parent := application_session_query_parent(w,s);
  bounds := application_session_query_bounds(w,parent);
  IF parent IS NULL OR bounds IS NULL OR public.conversation_rls_session_current(s) IS NOT TRUE
    OR session_recording_read_allowed(s) IS NOT TRUE THEN
    RAISE EXCEPTION 'access_unavailable' USING ERRCODE='42501';
  END IF;
  audience_user := CASE WHEN current_setting('app.agent_shared_audience',true)='true' THEN NULL ELSE actor::text END;
  assistants := coalesce(nullif(current_setting('app.agent_visibility_assistants',true),'')::jsonb,'null'::jsonb);

  FOR candidate IN
    SELECT m.id, m.sequence_num FROM public.session_messages m
    WHERE m.workspace_id=w AND m.session_id=s AND m.sequence_num BETWEEN first_sequence AND last_sequence
      AND (m.id,m.scope_version::text) IN (SELECT * FROM unnest(ids,versions))
      AND m.role IN ('user','assistant') AND m.scope_held IS FALSE
      AND scope_review_state_held('session_message',m.id) IS NOT TRUE
      AND public.conversation_rls_message_current(s,m.id,m.sequence_num)
      AND (NOT addressed_only OR m.channel_message_id IS NOT NULL) AND public.recent_native_dialogue_content(m.content)
    ORDER BY m.sequence_num
  LOOP
    -- An unreadable point contributes no text, observation or collection
    -- claim. A change after admission still fails the observation or recheck.
    envelope := application_compute_field_envelope(w,origin,'session_message',candidate.id,'read',NULL,fields);
    IF envelope IS NULL OR application_query_scope_admits_point(bounds,envelope->'source') IS NOT TRUE
      OR envelope#>>'{source,userId}' IS NOT NULL AND envelope#>>'{source,userId}' IS DISTINCT FROM audience_user
      OR envelope#>>'{source,assistantId}' IS NOT NULL AND assistants <> 'null'::jsonb
        AND NOT coalesce(assistants ? (envelope#>>'{source,assistantId}'),false)
    THEN CONTINUE; END IF;
    id := candidate.id;
    sequence := candidate.sequence_num;
    point := observe_application_field_projection(w,origin,'session_message',id,envelope#>>'{state,recordVersion}','read',NULL,fields);
    RETURN NEXT;
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION public.capture_recent_native_dialogue(uuid,uuid,integer,integer,uuid[],text[],boolean) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='app_user') THEN
    GRANT EXECUTE ON FUNCTION public.capture_recent_native_dialogue(uuid,uuid,integer,integer,uuid[],text[],boolean) TO app_user;
  END IF;
END $$;
COMMIT;

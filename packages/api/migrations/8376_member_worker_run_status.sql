-- [COMP:engine/introspection-tools] Worker inputs are private to the runtime.
-- Publish only status columns for a conversation the connected member may read.
BEGIN;
CREATE FUNCTION public.read_member_worker_status(target_session uuid, row_limit integer)
RETURNS TABLE(id uuid, status text, session_id uuid, created_at timestamptz, updated_at timestamptz)
LANGUAGE sql VOLATILE STRICT SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT w.id,w.status,w.session_id,w.created_at,w.updated_at
  FROM public.worker_runs w JOIN public.sessions s ON s.id=w.session_id
  JOIN public.assistants a ON a.id=s.assistant_id AND a.workspace_id=w.workspace_id
  WHERE w.session_id=target_session AND s.recording_revision IS NULL
    AND public.session_recording_read_allowed(s.id)
    AND public.assistant_visible_to_member(nullif(current_setting('app.current_user_id',true),'')::uuid,a.id)
    AND EXISTS (SELECT 1 FROM public.read_conversation_member_tiers(ARRAY[target_session],false) r WHERE r.tier='full')
  ORDER BY w.created_at DESC,w.id LIMIT greatest(1,least(row_limit,50))
$$;
REVOKE ALL ON FUNCTION public.read_member_worker_status(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.read_member_worker_status(uuid,integer) TO app_user;
COMMIT;

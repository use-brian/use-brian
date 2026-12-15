-- [COMP:workflow/tools] Private operation state for a verified Work recorder.
BEGIN;
CREATE TABLE public.recorded_workflow_proposals (
  id uuid NOT NULL UNIQUE,
  policy_id uuid NOT NULL REFERENCES public.channel_recording_policies(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  assistant_id uuid NOT NULL REFERENCES public.assistants(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  binding jsonb NOT NULL,
  source_sequence integer NOT NULL,
  action text NOT NULL CHECK (action IN ('create','update')),
  receipt text,
  visible_message_id text,
  source_version bigint NOT NULL,
  visible_version bigint,
  reply_required boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(session_id,assistant_id,actor_id)
);
ALTER TABLE public.recorded_workflow_proposals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.recorded_workflow_proposals FROM PUBLIC,app_user;
CREATE INDEX recorded_workflow_proposals_expiry ON public.recorded_workflow_proposals(expires_at) WHERE receipt IS NOT NULL;

-- Only the workflow writer's transaction can use the opaque, server-owned
-- proposal handle. Nothing in the function returns the receipt or tool data.
CREATE FUNCTION public.consume_recorded_workflow_proposal(proposal uuid, approval_message text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE slot public.recorded_workflow_proposals; approval jsonb; actor uuid := nullif(current_setting('app.current_user_id',true),'')::uuid;
BEGIN
  SELECT * INTO slot FROM public.recorded_workflow_proposals WHERE id=proposal AND actor_id=actor FOR UPDATE;
  IF NOT FOUND OR slot.receipt IS NULL OR slot.visible_message_id IS NULL OR slot.expires_at <= clock_timestamp() THEN RETURN false; END IF;
  -- Changes to Telegram bindings/routes advance the epoch. Approver role
  -- and wall-clock expiry have their own owners, even without a config edit.
  FOR approval IN SELECT value->3 FROM jsonb_array_elements(slot.binding->'approvals') LOOP
    PERFORM 1 FROM public.workspace_members
      WHERE workspace_id=slot.workspace_id AND user_id=(approval->>'approvedByUserId')::uuid AND role IN ('owner','admin') FOR SHARE;
    IF NOT FOUND OR (approval->>'expiresAt')::timestamptz<=clock_timestamp() THEN RETURN false; END IF;
  END LOOP;
  PERFORM 1 FROM public.channel_recording_policies p
    JOIN public.telegram_recording_authority_epochs epoch ON epoch.workspace_id=p.workspace_id
    JOIN public.sessions s ON s.id=p.session_id AND s.workspace_id=p.workspace_id
    JOIN public.conversation_envelopes e ON e.session_id=s.id AND e.workspace_id=p.workspace_id
    JOIN public.channel_integrations ci ON ci.id=p.integration_id
    JOIN public.channels c ON c.id=ci.channel_id
    JOIN public.workspace_members wm ON wm.workspace_id=p.workspace_id AND wm.user_id=actor
    JOIN public.linked_identities li ON li.user_id=actor AND li.provider='telegram'
    JOIN public.session_messages m ON m.session_id=p.session_id AND m.channel_message_id=approval_message
    JOIN public.session_messages preview ON preview.session_id=p.session_id AND preview.channel_message_id=slot.visible_message_id
    JOIN public.session_messages request ON request.session_id=p.session_id AND request.sequence_num=slot.source_sequence
    WHERE p.id=slot.policy_id AND p.enabled AND p.destination='workspace' AND p.workspace_id=slot.workspace_id
      AND p.session_id=slot.session_id AND p.revision=(slot.binding->>'revision')::integer
      AND p.conversation_id=slot.binding->>'address' AND ci.id::text=slot.binding->>'integrationId'
      AND ci.bot_user_id=slot.binding->>'botId' AND ci.identity_generation=(slot.binding->>'generation')::bigint
      AND ci.status='active' AND c.status='active' AND c.workspace_id=p.workspace_id
      AND li.provider_id=slot.binding->>'speakerId' AND li.id::text=slot.binding->>'linkId'
      AND extract(epoch FROM li.linked_at)::text=slot.binding->>'linkedAt'
      AND m.role='user' AND m.sender_user_id=actor AND request.role='user' AND request.sender_user_id=actor
      AND approval_message ~ '^[0-9]{1,19}$' AND slot.visible_message_id ~ '^[0-9]{1,19}$'
      AND approval_message::numeric > slot.visible_message_id::numeric
      AND preview.role='assistant' AND m.sequence_num>preview.sequence_num AND preview.sequence_num>request.sequence_num
      AND NOT public.scope_review_state_held('session_message',m.id)
      AND NOT public.scope_review_state_held('session_message',preview.id)
      AND NOT public.scope_review_state_held('session_message',request.id)
      AND epoch.revision::text=slot.binding->>'epoch' AND e.version::text=slot.binding->>'envelope'
      AND s.recording_policy_id=p.id AND s.recording_revision=p.revision AND s.assistant_id=slot.assistant_id
      AND s.channel_type='telegram' AND s.channel_id=p.conversation_id AND s.archived_at IS NULL
      AND s.visibility='workspace' AND NOT s.recording_privacy_held AND NOT public.scope_review_state_held('session',s.id)
      AND NOT m.scope_held AND NOT request.scope_held AND NOT preview.scope_held
      AND request.scope_version=slot.source_version AND preview.scope_version=slot.visible_version
    FOR SHARE OF p,epoch,s,e,ci,c,wm,li,m,preview,request;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.recorded_workflow_proposals SET receipt=NULL WHERE id=proposal AND expires_at>clock_timestamp()
    AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(slot.binding->'approvals') entry
      WHERE (entry->3->>'expiresAt')::timestamptz<=clock_timestamp());
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.consume_recorded_workflow_proposal(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.consume_recorded_workflow_proposal(uuid,text) TO app_user;
COMMIT;

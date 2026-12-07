-- [COMP:api/delivery-authority] Restore future plain-text intake for proven
-- pre-enforcement shared conversations. No historical message is copied or relabelled.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;

-- The same ordered snapshot supplies both the live group bindings and the
-- comparison against their historical approval and bot identity.
CREATE FUNCTION public.telegram_group_input_approval_set(w uuid, destination text, parent text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_array(ci.id,ci.bot_user_id,ci.identity_generation,b)
   ORDER BY ci.id,b),'[]'::jsonb)
 FROM public.channel_integrations ci JOIN public.channels c ON c.id=ci.channel_id
 CROSS JOIN LATERAL jsonb_array_elements(CASE
   WHEN NOT (coalesce(ci.config,'{}'::jsonb) ? 'deliveryAudienceBindings') THEN '[]'::jsonb
   WHEN jsonb_typeof(ci.config->'deliveryAudienceBindings')='array' THEN ci.config->'deliveryAudienceBindings'
   ELSE jsonb_build_array(jsonb_build_object('version',1,'channelId',destination,'audienceType','invalid'))
 END) b
 WHERE c.workspace_id=w AND ci.channel_type='telegram' AND ci.status='active' AND c.status='active'
 AND b->>'version'='1' AND b->>'channelId' IN (destination,parent)
$$;
REVOKE ALL ON FUNCTION public.telegram_group_input_approval_set(uuid,text,text) FROM PUBLIC,app_user;

CREATE TABLE public.telegram_group_input_continuity (
 workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
 assistant_id uuid NOT NULL REFERENCES public.assistants(id) ON DELETE CASCADE,
 conversation_id text NOT NULL,
 integration_id uuid NOT NULL REFERENCES public.channel_integrations(id) ON DELETE CASCADE,
 route_id uuid NOT NULL REFERENCES public.channel_assistants(id) ON DELETE CASCADE,
 approvals jsonb NOT NULL,
 activated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 PRIMARY KEY(workspace_id,assistant_id,conversation_id,integration_id)
);
ALTER TABLE public.telegram_group_input_continuity ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.telegram_group_input_continuity FROM PUBLIC,app_user;

-- Migration 772 shipped the first full-group input clearance check. Require
-- provider receipts for an exchange at Internal while this same grant, route
-- and installation were already in effect, before that local upgrade.
-- Malformed historical approval timestamps do not stop other installations
-- from upgrading. This helper is private to the migration connection.
CREATE FUNCTION pg_temp.telegram_legacy_approval_time(value text) RETURNS timestamptz
LANGUAGE sql STABLE AS $$
 SELECT CASE WHEN value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
   AND pg_input_is_valid(value,'timestamp with time zone') THEN value::timestamptz END
$$;
WITH legacy AS (
 SELECT s.*, split_part(s.channel_id,':',1) AS parent_chat, cut.applied_at AS cutoff
 FROM public.sessions s JOIN public.assistants a ON a.id=s.assistant_id AND a.workspace_id=s.workspace_id
 CROSS JOIN public._migrations cut
 WHERE cut.name='772_channel_media_receipts.sql' AND s.created_at < cut.applied_at
 AND s.channel_type='telegram' AND s.channel_id ~ '^-[0-9]+(:topic:[0-9]+|:discussion:[0-9]+)?$'
 AND s.visibility='workspace' AND s.anchor_kind='channel' AND s.anchor_ref=s.channel_id
 AND s.room_capture AND s.recording_privacy_held AND NOT s.provider_conversation_context
 AND s.recording_policy_id IS NULL AND s.recording_revision IS NULL AND s.archived_at IS NULL
 AND s.context_group_id IS NULL AND s.context_project_id IS NULL AND s.context_compartments='{}'
 AND a.clearance='internal' AND s.effective_clearance='internal' AND s.clearance_source='assistant'
), candidates AS (
 SELECT s.*, ci.id AS installation, route.id AS route, ci.created_at AS installed_at,
        route.created_at AS routed_at, audience.approvals
 FROM legacy s JOIN public.channels c ON c.workspace_id=s.workspace_id AND c.status='active' AND c.channel_type='telegram'
 JOIN public.channel_integrations ci ON ci.channel_id=c.id AND ci.status='active' AND ci.channel_type='telegram'
   AND ci.bot_user_id IS NOT NULL AND ci.identity_generation=1
 CROSS JOIN LATERAL (SELECT ca.id,ca.assistant_id,ca.created_at FROM public.channel_assistants ca WHERE ca.channel_id=c.id
   AND (ca.external_surface_id IN (s.channel_id,s.parent_chat) OR ca.external_surface_id IS NULL)
   ORDER BY CASE WHEN ca.external_surface_id=s.channel_id THEN 1 WHEN ca.external_surface_id=s.parent_chat THEN 2 ELSE 3 END
   LIMIT 1) route
 CROSS JOIN LATERAL (SELECT public.telegram_group_input_approval_set(s.workspace_id,s.channel_id,s.parent_chat) AS approvals) audience
 WHERE 'chat'=ANY(c.enabled_capabilities) AND route.assistant_id=s.assistant_id AND jsonb_array_length(audience.approvals)>0
 AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(audience.approvals) item
   LEFT JOIN public.workspace_members member ON member.workspace_id=s.workspace_id AND member.user_id::text=item->3->>'approvedByUserId'
   WHERE item->>0<>ci.id::text OR item->3 ? 'inputClearance' OR item->3->>'recipientUserId' IS NOT NULL
      OR item->3->>'audienceType' IS DISTINCT FROM 'group' OR item->3->>'clearance' IS DISTINCT FROM 'confidential'
      OR member.role IS NULL OR member.role NOT IN ('owner','admin')
      OR NOT coalesce(isfinite(pg_temp.telegram_legacy_approval_time(item->3->>'approvedAt')),false)
      OR item->3->>'expiresAt' IS NOT NULL AND NOT coalesce(
        pg_temp.telegram_legacy_approval_time(item->3->>'expiresAt')>statement_timestamp(),false))
)
INSERT INTO public.telegram_group_input_continuity(workspace_id,assistant_id,conversation_id,integration_id,route_id,approvals)
 SELECT DISTINCT s.workspace_id,s.assistant_id,s.channel_id,s.installation,s.route,s.approvals
 FROM candidates s WHERE EXISTS (
  SELECT 1 FROM public.session_messages u JOIN public.session_messages reply ON reply.session_id=u.session_id
  WHERE u.session_id=s.id AND u.role='user' AND u.sender_user_id IS NOT NULL
    AND reply.role='assistant' AND (reply.sender_assistant_id IS NULL OR reply.sender_assistant_id=s.assistant_id)
    AND reply.sequence_num>u.sequence_num AND reply.created_at>=u.created_at AND reply.created_at<s.cutoff
    AND u.created_at>=greatest(s.installed_at,s.routed_at,
      (SELECT max(pg_temp.telegram_legacy_approval_time(item->3->>'approvedAt')) FROM jsonb_array_elements(s.approvals) item))
    AND u.channel_message_id ~ '^[1-9][0-9]*$' AND reply.channel_message_id ~ '^[1-9][0-9]*$'
    AND u.sensitivity='internal' AND reply.sensitivity='internal' AND NOT u.scope_held AND NOT reply.scope_held
    AND u.compartments='{}' AND reply.compartments='{}' AND u.project_ids='{}' AND reply.project_ids='{}'
    AND u.workspace_id=s.workspace_id AND reply.workspace_id=s.workspace_id
    AND u.user_id IS NULL AND u.assistant_id IS NULL AND reply.user_id IS NULL AND reply.assistant_id IS NULL
 );
COMMIT;

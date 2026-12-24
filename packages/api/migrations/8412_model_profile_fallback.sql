-- Consent to a broader set of errors must be explicit. Neither the previous
-- quota-only permission nor the connection-wide outage flag authorizes it.
ALTER TABLE public.workspace_custom_llm_profiles DROP COLUMN quota_fallback_profile_id;
ALTER TABLE public.workspace_custom_llm_endpoints DROP COLUMN fallback_to_default_on_failure;

CREATE TABLE public.model_profile_fallbacks (
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  selector text NOT NULL,
  source_profile_id uuid,
  subscriber_id uuid,
  plan text,
  token_workspace_id uuid REFERENCES public.workspace_aliyun_token_plan(workspace_id) ON DELETE CASCADE,
  gemini_provider text,
  fallback_profile_id uuid,
  use_deployment boolean NOT NULL DEFAULT false,
  UNIQUE NULLS NOT DISTINCT (workspace_id, selector, subscriber_id),
  FOREIGN KEY (source_profile_id, workspace_id) REFERENCES public.workspace_custom_llm_profiles(id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, subscriber_id, plan) REFERENCES public.personal_qwen_coding_plan(workspace_id, user_id, plan) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, gemini_provider) REFERENCES public.workspace_llm_provider_settings(workspace_id, provider) ON DELETE CASCADE,
  FOREIGN KEY (fallback_profile_id, workspace_id) REFERENCES public.workspace_custom_llm_profiles(id, workspace_id) ON DELETE SET NULL (fallback_profile_id),
  CHECK (source_profile_id <> fallback_profile_id),
  CHECK ((subscriber_id IS NULL) = (plan IS NULL)),
  CHECK (num_nonnulls(source_profile_id, subscriber_id, token_workspace_id, gemini_provider) <= 1),
  CHECK (CASE
    WHEN source_profile_id IS NOT NULL THEN selector = 'custom:' || source_profile_id::text
    WHEN subscriber_id IS NOT NULL THEN selector = plan AND plan = 'qwen-coding-plan'
    WHEN token_workspace_id IS NOT NULL THEN selector LIKE 'aliyun-token-plan:%' AND token_workspace_id = workspace_id
    WHEN gemini_provider IS NOT NULL THEN selector LIKE 'gemini:%' AND gemini_provider = 'gemini'
    ELSE selector LIKE 'managed:%' END)
);
ALTER TABLE public.model_profile_fallbacks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.model_profile_fallbacks FROM PUBLIC, app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.model_profile_fallbacks TO app_user;
CREATE POLICY model_profile_fallback_owner ON public.model_profile_fallbacks FOR ALL TO app_user
  USING (EXISTS (SELECT FROM public.workspace_members m
    WHERE m.workspace_id = model_profile_fallbacks.workspace_id
      AND m.user_id = nullif(current_setting('app.current_user_id', true), '')::uuid
      AND (m.user_id = subscriber_id OR (subscriber_id IS NULL AND m.role IN ('owner','admin')))));

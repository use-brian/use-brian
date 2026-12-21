BEGIN;

-- A null target is the default. Never redirect a deleted profile to Brian billing.
ALTER TABLE public.workspace_custom_llm_profiles
  ADD COLUMN quota_fallback_profile_id uuid,
  ADD CHECK (quota_fallback_profile_id <> id),
  ADD FOREIGN KEY (quota_fallback_profile_id, workspace_id)
    REFERENCES public.workspace_custom_llm_profiles (id, workspace_id)
    ON DELETE SET NULL (quota_fallback_profile_id) DEFERRABLE INITIALLY IMMEDIATE;

CREATE INDEX workspace_custom_llm_quota_fallback_target
  ON public.workspace_custom_llm_profiles (quota_fallback_profile_id)
  WHERE quota_fallback_profile_id IS NOT NULL;

COMMIT;

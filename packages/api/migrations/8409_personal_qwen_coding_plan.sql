-- A subscription belongs to one member, never to workspace routing.
CREATE TABLE public.personal_qwen_coding_plan (
  workspace_id uuid NOT NULL,
  user_id uuid NOT NULL,
  api_key_encrypted bytea NOT NULL,
  plan text NOT NULL CHECK (plan IN ('qwen-coding-plan', 'aliyun-token-plan')),
  PRIMARY KEY (workspace_id, user_id, plan),
  FOREIGN KEY (workspace_id, user_id)
    REFERENCES public.workspace_members(workspace_id, user_id) ON DELETE CASCADE
);
ALTER TABLE public.personal_qwen_coding_plan ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.personal_qwen_coding_plan FROM PUBLIC, app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.personal_qwen_coding_plan TO app_user;
CREATE POLICY personal_qwen_subscriber ON public.personal_qwen_coding_plan FOR ALL TO app_user
  USING (user_id = nullif(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.current_user_id', true), '')::uuid);

-- Workspace opt-in is independent of any previously saved personal key.
CREATE TABLE public.workspace_aliyun_token_plan (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
  api_key_encrypted bytea NOT NULL
);
ALTER TABLE public.workspace_aliyun_token_plan ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.workspace_aliyun_token_plan FROM PUBLIC, app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.workspace_aliyun_token_plan TO app_user;
CREATE POLICY workspace_aliyun_admin ON public.workspace_aliyun_token_plan FOR ALL TO app_user
  USING (EXISTS (SELECT FROM public.workspace_members m
    WHERE m.workspace_id = workspace_aliyun_token_plan.workspace_id
      AND m.user_id = nullif(current_setting('app.current_user_id', true), '')::uuid
      AND m.role IN ('owner', 'admin')));

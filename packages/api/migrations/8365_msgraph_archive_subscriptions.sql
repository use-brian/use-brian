BEGIN;

-- Selection generations are intentionally independent of remote cleanup.
-- Deselecting removes the capture authority immediately, while a worker can
-- still DELETE its old subscription until Graph acknowledges or it expires.
CREATE TABLE msgraph_archive_subscriptions (
  selection_id uuid PRIMARY KEY,
  instance_id uuid NOT NULL REFERENCES connector_instance(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  tenant_id text NOT NULL,
  account_id text NOT NULL,
  chat_id text NOT NULL,
  subscription_id text UNIQUE,
  state_digest text,
  expires_at timestamptz,
  renew_at timestamptz NOT NULL DEFAULT now(),
  retry_at timestamptz NOT NULL DEFAULT now(),
  lease uuid,
  lease_until timestamptz
);
CREATE INDEX msgraph_archive_subscriptions_due ON msgraph_archive_subscriptions(retry_at, renew_at);
ALTER TABLE msgraph_archive_subscriptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON msgraph_archive_subscriptions FROM PUBLIC, app_user;
COMMIT;

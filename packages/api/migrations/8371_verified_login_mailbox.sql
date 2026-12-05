-- Mailbox evidence from verified Google, OIDC and email sign-ins.
ALTER TABLE auth_sessions ADD COLUMN verified_mailbox text;

CREATE TABLE verified_email_oauth_grants (
  code_hash text PRIMARY KEY,
  challenge text NOT NULL,
  redirect_uri text NOT NULL,
  session_id uuid NOT NULL REFERENCES auth_sessions(id) ON DELETE CASCADE,
  email text NOT NULL,
  expires_at timestamptz NOT NULL,
  token_hash text UNIQUE
);
CREATE INDEX verified_email_oauth_grants_expiry ON verified_email_oauth_grants(expires_at);
ALTER TABLE verified_email_oauth_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON verified_email_oauth_grants FROM PUBLIC;

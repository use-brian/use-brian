-- [COMP:msgraph/archive-sync] User-owned Microsoft Graph chat selections and resumable scans.
BEGIN;

-- One active selection set per OAuth instance. The application can rebind an
-- empty set; archive IDs retain the original Microsoft account and workspace.
CREATE TABLE msgraph_archive_accounts (
  instance_id uuid PRIMARY KEY REFERENCES connector_instance(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id text NOT NULL,
  account_id text NOT NULL,
  UNIQUE(instance_id, workspace_id, owner_user_id, tenant_id, account_id)
);

CREATE TABLE msgraph_archive_chats (
  instance_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  tenant_id text NOT NULL,
  account_id text NOT NULL,
  chat_id text NOT NULL,
  display_name text NOT NULL,
  id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  include_history boolean NOT NULL,
  selected_at timestamptz NOT NULL DEFAULT now(),
  -- The completed scan's start time; source reads overlap this watermark.
  last_sync_at timestamptz,
  scan_started_at timestamptz,
  next_link text,
  next_sync_at timestamptz NOT NULL DEFAULT now(),
  lease_id uuid,
  lease_until timestamptz,
  last_error text,
  PRIMARY KEY(instance_id, chat_id),
  FOREIGN KEY(instance_id, workspace_id, owner_user_id, tenant_id, account_id)
    REFERENCES msgraph_archive_accounts(instance_id, workspace_id, owner_user_id, tenant_id, account_id)
    ON DELETE CASCADE
);
CREATE INDEX msgraph_archive_due ON msgraph_archive_chats(next_sync_at);
-- Pending delivery and terminal relay errors are part of the picker status.
CREATE INDEX ingest_outbox_msgraph_delivery ON ingest_outbox((source_cursor->>'selectionId'),status)
  WHERE source='msgraph' AND status<>'delivered';
CREATE TABLE msgraph_archive_deletions (
  selection_id uuid NOT NULL REFERENCES msgraph_archive_chats(id) ON DELETE CASCADE,
  message_id text NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(selection_id, message_id)
);

-- System-worker tables. The authenticated API verifies the owning person,
-- selected workspace and connector before changing selection state.
ALTER TABLE msgraph_archive_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE msgraph_archive_chats ENABLE ROW LEVEL SECURITY;
ALTER TABLE msgraph_archive_deletions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON msgraph_archive_accounts, msgraph_archive_chats, msgraph_archive_deletions FROM PUBLIC, app_user;
COMMIT;

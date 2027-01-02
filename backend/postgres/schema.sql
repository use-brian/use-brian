CREATE TABLE IF NOT EXISTS workflow_definitions (
    name text PRIMARY KEY,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object')
);

-- Existing @references used to import a workflow's actions. Copy just the
-- referenced lists once, with no ongoing link to workflow_definitions.
DO $migration$
BEGIN
    IF to_regclass('action_sequences') IS NULL THEN
        CREATE TABLE action_sequences (
            name text PRIMARY KEY,
            version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
            definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object')
        );
        INSERT INTO action_sequences (name, definition)
        SELECT src.name, jsonb_strip_nulls(jsonb_build_object(
            'name', src.name, 'actions', src.definition->'actions',
            'inputMappings', src.definition->'inputMappings'))
        FROM workflow_definitions src
        WHERE src.definition ? 'actions' AND EXISTS (
            SELECT 1 FROM workflow_definitions caller
            WHERE (caller.definition->'actions') ? ('@' || src.name)
        );
    END IF;
END
$migration$;

CREATE TABLE IF NOT EXISTS workflow_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event jsonb NOT NULL,
    status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
    history jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(history) = 'array'),
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz
);

CREATE TABLE IF NOT EXISTS workflow_counts (
    trigger_type text PRIMARY KEY,
    total bigint NOT NULL CHECK (total > 0)
);

ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS max_attempts integer CHECK (max_attempts > 0);
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS pending_signature text;
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS pending_steps jsonb;
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS follow_ups jsonb;
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS parent_run_id uuid REFERENCES workflow_runs(id);
-- Reruns are independent roots. A run can have many reruns and one routed child.
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS rerun_of uuid REFERENCES workflow_runs(id);
CREATE UNIQUE INDEX IF NOT EXISTS workflow_runs_one_child ON workflow_runs(parent_run_id) WHERE parent_run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS workflow_runs_pending ON workflow_runs (started_at) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS workspaces (
    id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
    created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO workspaces (id,name) VALUES ('default','Personal') ON CONFLICT DO NOTHING;

-- Migrate pre-workspace installations without changing their URLs or run IDs.
DO $scope$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['workflow_definitions','action_sequences','workflow_counts','workflow_runs']
    LOOP
        IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid=t::regclass AND attname='workspace_id' AND NOT attisdropped) THEN
            EXECUTE format('ALTER TABLE %I ADD COLUMN workspace_id text NOT NULL DEFAULT ''default'' REFERENCES workspaces(id)', t);
            IF t <> 'workflow_runs' THEN
                EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I, ADD PRIMARY KEY (workspace_id, %I)', t, t || '_pkey',
                    CASE WHEN t='workflow_counts' THEN 'trigger_type' ELSE 'name' END);
            END IF;
        END IF;
    END LOOP;
END
$scope$;
CREATE INDEX IF NOT EXISTS workspace_pending_runs ON workflow_runs(workspace_id,started_at) WHERE status='running';

-- An installation exists exactly while its row exists. Import the old
-- enabled flags only when creating the table, never after an uninstall.
DO $plugins$
BEGIN
    IF to_regclass('workspace_plugins') IS NULL THEN
        CREATE TABLE workspace_plugins (
            workspace_id text NOT NULL REFERENCES workspaces(id),
            plugin_id text NOT NULL CHECK (plugin_id IN ('page','office')),
            installed_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY(workspace_id, plugin_id)
        );
        IF to_regclass('workspace_providers') IS NOT NULL THEN
            INSERT INTO workspace_plugins(workspace_id,plugin_id)
            SELECT workspace_id,provider FROM workspace_providers WHERE enabled;
        END IF;
    END IF;
END
$plugins$;

-- The head points to an immutable, retrievable revision. All keys include scope.
CREATE TABLE IF NOT EXISTS workspace_items (
    workspace_id text NOT NULL REFERENCES workspaces(id),
    provider text NOT NULL CHECK(provider IN ('page','office')),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    title text NOT NULL,
    family text NOT NULL CHECK(family IN ('page','document','spreadsheet','presentation')),
    version bigint NOT NULL DEFAULT 1,
    archived boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(workspace_id,provider,id)
);
-- Replace the original Page/Office-only checks once, including on upgraded databases.
DO $record_plugins$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='workspace_items'::regclass AND conname='workspace_item_kind') THEN
        ALTER TABLE workspace_plugins DROP CONSTRAINT workspace_plugins_plugin_id_check,
            ADD CONSTRAINT workspace_plugins_plugin_id_check CHECK(plugin_id IN ('page','office','projects','crm'));
        ALTER TABLE workspace_items DROP CONSTRAINT workspace_items_provider_check,
            DROP CONSTRAINT workspace_items_family_check,
            ADD CONSTRAINT workspace_item_kind CHECK (
                (provider='page' AND family='page') OR
                (provider='office' AND family IN ('document','spreadsheet','presentation')) OR
                (provider='projects' AND family IN ('project','task')) OR
                (provider='crm' AND family IN ('company','contact','deal')));
    END IF;
END
$record_plugins$;
DO $workspace_connectors$
BEGIN
    IF EXISTS (SELECT FROM pg_constraint WHERE conrelid='workspace_plugins'::regclass AND conname='workspace_plugins_plugin_id_check') THEN
        ALTER TABLE workspace_plugins DROP CONSTRAINT workspace_plugins_plugin_id_check,
            ADD CONSTRAINT workspace_plugin_kind CHECK(plugin_id IN ('page','office','projects','crm','dispatch'));
    END IF;
END
$workspace_connectors$;
DO $browser_plugin$
BEGIN
    IF EXISTS (SELECT FROM pg_constraint WHERE conrelid='workspace_plugins'::regclass AND conname='workspace_plugin_kind') THEN
        ALTER TABLE workspace_plugins DROP CONSTRAINT workspace_plugin_kind,
            ADD CONSTRAINT workspace_plugin_with_browser CHECK(plugin_id IN ('page','office','projects','crm','dispatch','browser'));
    END IF;
END
$browser_plugin$;
DO $library_plugins$
BEGIN
    IF EXISTS (SELECT FROM pg_constraint WHERE conrelid='workspace_plugins'::regclass AND conname='workspace_plugin_with_browser') THEN
        ALTER TABLE workspace_plugins DROP CONSTRAINT workspace_plugin_with_browser,
            ADD CONSTRAINT workspace_plugin_apps CHECK(plugin_id IN
                ('page','office','projects','crm','dispatch','browser','feed','memory','brain','graph','skills','shopify','google'));
        ALTER TABLE workspace_items DROP CONSTRAINT workspace_item_kind,
            ADD CONSTRAINT workspace_item_kind CHECK (
                (provider='page' AND family='page') OR
                (provider='office' AND family IN ('document','spreadsheet','presentation')) OR
                (provider='projects' AND family IN ('project','task')) OR
                (provider='crm' AND family IN ('company','contact','deal')) OR
                (provider='feed' AND family IN ('campaign','draft')) OR
                (provider='memory' AND family='memory') OR
                (provider='brain' AND family='knowledge') OR
                (provider='graph' AND family IN ('entity','edge')) OR
                (provider='skills' AND family='skill'));
    END IF;
END
$library_plugins$;
CREATE TABLE IF NOT EXISTS page_recordings (
    workspace_id text NOT NULL, provider text NOT NULL DEFAULT 'page' CHECK(provider='page'),
    id uuid NOT NULL DEFAULT gen_random_uuid(), page_id uuid NOT NULL, mime text NOT NULL, transcript text NOT NULL,
    step_key text, UNIQUE(workspace_id,step_key),
    parts integer NOT NULL CHECK(parts BETWEEN 0 AND 128), created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(workspace_id,id),
    FOREIGN KEY(workspace_id,provider,page_id) REFERENCES workspace_items(workspace_id,provider,id)
);
CREATE TABLE IF NOT EXISTS page_recording_audio (
    workspace_id text NOT NULL, id uuid NOT NULL, part integer NOT NULL, audio bytea NOT NULL,
    PRIMARY KEY(workspace_id,id,part),
    FOREIGN KEY(workspace_id,id) REFERENCES page_recordings(workspace_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS workspace_item_list ON workspace_items(workspace_id,provider,archived,updated_at DESC);
CREATE TABLE IF NOT EXISTS workspace_revisions (
    workspace_id text NOT NULL,
    provider text NOT NULL,
    id uuid NOT NULL,
    version bigint NOT NULL,
    title text NOT NULL,
    content jsonb NOT NULL,
    archived boolean NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    step_key text,
    PRIMARY KEY(workspace_id,provider,id,version),
    FOREIGN KEY(workspace_id,provider,id) REFERENCES workspace_items(workspace_id,provider,id),
    UNIQUE(workspace_id,provider,step_key)
);
-- Temporary block IDs are part of a patch result that later steps may map.
ALTER TABLE workspace_revisions ADD COLUMN IF NOT EXISTS step_ids jsonb;

-- A user belongs to exactly one workspace. IDs can repeat in other workspaces.
CREATE TABLE IF NOT EXISTS workspace_members (
    workspace_id text NOT NULL REFERENCES workspaces(id),
    member_id text NOT NULL,
    teams text[] NOT NULL DEFAULT '{}',
    admin boolean NOT NULL DEFAULT false,
    PRIMARY KEY (workspace_id,member_id)
);
CREATE TABLE IF NOT EXISTS workspace_teams (
    workspace_id text NOT NULL REFERENCES workspaces(id),
    name text NOT NULL,
    PRIMARY KEY (workspace_id,name)
);
ALTER TABLE workspace_items ADD COLUMN IF NOT EXISTS tag text NOT NULL DEFAULT 'workspace';
ALTER TABLE workflow_definitions ADD COLUMN IF NOT EXISTS tag text NOT NULL DEFAULT 'workspace';
ALTER TABLE action_sequences ADD COLUMN IF NOT EXISTS tag text NOT NULL DEFAULT 'workspace';
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS tag text NOT NULL DEFAULT 'workspace';
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS actor text;
DO $counts$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='workflow_counts'::regclass AND attname='tag' AND NOT attisdropped) THEN
        ALTER TABLE workflow_counts ADD COLUMN tag text NOT NULL DEFAULT 'workspace',
            DROP CONSTRAINT workflow_counts_pkey, ADD PRIMARY KEY (workspace_id,tag,trigger_type);
    END IF;
END
$counts$;
CREATE INDEX IF NOT EXISTS visible_items ON workspace_items(workspace_id,provider,archived,tag,updated_at DESC);
-- A definition edit and its timer change are a single version-checked write.
ALTER TABLE workflow_definitions
    ADD COLUMN IF NOT EXISTS next_run_at timestamptz,
    ADD COLUMN IF NOT EXISTS schedule_owner text,
    ADD COLUMN IF NOT EXISTS schedule_retry_at timestamptz,
    ADD COLUMN IF NOT EXISTS schedule_status text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS workflow_due ON workflow_definitions(next_run_at) WHERE next_run_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS visible_workflows ON workflow_definitions(workspace_id,tag,name);
CREATE INDEX IF NOT EXISTS visible_sequences ON action_sequences(workspace_id,tag,name);
CREATE INDEX IF NOT EXISTS visible_runs ON workflow_runs(workspace_id,tag,started_at DESC);
CREATE INDEX IF NOT EXISTS workflow_run_history ON workflow_runs(workspace_id,(event->>'workflow'),started_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS visible_messages ON workflow_runs(workspace_id,tag,started_at DESC,id)
 WHERE actor IS NOT NULL AND parent_run_id IS NULL AND event->>'trigger'='message'
 AND jsonb_typeof(event->'data'->'text')='string';

CREATE TABLE IF NOT EXISTS workspace_themes (
    workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    id text NOT NULL DEFAULT gen_random_uuid()::text,
    seed jsonb NOT NULL CHECK (jsonb_typeof(seed) = 'object'),
    version bigint NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS chat_messages (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    tag text NOT NULL,
    sender text,
    body text NOT NULL,
    run_id uuid UNIQUE REFERENCES workflow_runs(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_by_audience ON chat_messages(workspace_id, tag, created_at DESC, id DESC);

-- Presentation only. Account IDs, workspace IDs and audience tags stay stable.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS icon_seed integer;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS icon_png bytea;

-- Upgrade the old shared accounts once. Single-workspace tokens still work.
-- A formerly shared token can only be exchanged for independent credentials.
DO $users$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='workspace_members'::regclass AND attname='token_hash' AND NOT attisdropped) THEN
        ALTER TABLE workspace_members
            ADD COLUMN token_hash bytea UNIQUE,
            ADD COLUMN legacy_hash bytea,
            ADD COLUMN display_name text NOT NULL DEFAULT '',
            ADD COLUMN avatar_png bytea,
            ADD COLUMN removed boolean NOT NULL DEFAULT false;
        IF EXISTS (SELECT FROM pg_constraint WHERE conrelid='workspace_members'::regclass AND conname='workspace_members_member_id_fkey') THEN
            ALTER TABLE accounts ADD COLUMN IF NOT EXISTS display_name text NOT NULL DEFAULT '';
            ALTER TABLE accounts ADD COLUMN IF NOT EXISTS avatar_png bytea;
            WITH previous AS (
                SELECT a.*, count(*) OVER (PARTITION BY a.id) AS memberships, m.workspace_id
                FROM accounts a JOIN workspace_members m ON m.member_id=a.id
            )
            UPDATE workspace_members m SET display_name=p.display_name,avatar_png=p.avatar_png,
                token_hash=CASE WHEN p.memberships=1 THEN p.token_hash END,
                legacy_hash=CASE WHEN p.memberships>1 THEN p.token_hash END
            FROM previous p WHERE m.member_id=p.id AND m.workspace_id=p.workspace_id;
            ALTER TABLE workspace_members DROP CONSTRAINT workspace_members_member_id_fkey;
            ALTER TABLE workflow_runs DROP CONSTRAINT IF EXISTS workflow_runs_actor_fkey;
            ALTER TABLE chat_messages DROP CONSTRAINT IF EXISTS chat_messages_sender_fkey;
            ALTER TABLE accounts RENAME TO retired_shared_accounts;
        END IF;
        INSERT INTO workspace_teams SELECT DISTINCT workspace_id,unnest(teams) FROM workspace_members;
        -- Keep history for departed users and prevent recycling personal tags.
        INSERT INTO workspace_members(workspace_id,member_id,removed)
            SELECT workspace_id,actor,true FROM workflow_runs WHERE actor IS NOT NULL
            UNION SELECT workspace_id,sender,true FROM chat_messages WHERE sender IS NOT NULL
            UNION SELECT workspace_id,substr(tag,10),true FROM workspace_items WHERE tag LIKE 'personal:%'
            UNION SELECT workspace_id,substr(tag,10),true FROM workflow_definitions WHERE tag LIKE 'personal:%'
            UNION SELECT workspace_id,substr(tag,10),true FROM action_sequences WHERE tag LIKE 'personal:%'
            ON CONFLICT DO NOTHING;
        ALTER TABLE workflow_runs ADD FOREIGN KEY(workspace_id,actor) REFERENCES workspace_members(workspace_id,member_id);
        ALTER TABLE chat_messages ADD FOREIGN KEY(workspace_id,sender) REFERENCES workspace_members(workspace_id,member_id);
        ALTER TABLE workspace_members ADD CHECK (
            (removed AND NOT admin AND token_hash IS NULL AND legacy_hash IS NULL)
            OR (NOT removed AND num_nonnulls(token_hash,legacy_hash)=1)
        );
    END IF;
END
$users$;

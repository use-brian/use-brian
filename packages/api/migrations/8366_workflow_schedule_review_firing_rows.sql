BEGIN;

-- The app role only sees its own scheduled_jobs rows. A reviewed handoff must
-- retire firing rows owned by the preceding actor before inserting the new
-- row. Keep this privilege on the exact approved workflow update, not on the
-- app role or on a callable job deletion API.
CREATE FUNCTION retire_reviewed_workflow_firing_rows() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  review_id uuid := nullif(current_setting('app.workflow_schedule_review', true), '')::uuid;
  actor uuid := nullif(current_setting('app.current_user_id', true), '')::uuid;
BEGIN
  IF review_id IS NULL OR actor IS NULL OR NEW.schedule_authoring_user_id IS DISTINCT FROM actor THEN
    RETURN NULL;
  END IF;
  IF EXISTS (
    SELECT 1 FROM workflow_schedule_edit_reviews r
    JOIN auth_sessions s ON s.id = r.session_id AND s.user_id = r.actor_id
    JOIN users u ON u.id = r.actor_id
    JOIN workspace_members m ON m.workspace_id = OLD.workspace_id AND m.user_id = r.actor_id
    JOIN workspace_access_policies p ON p.workspace_id = OLD.workspace_id
    WHERE r.id = review_id AND r.actor_id = actor AND r.workflow_id = OLD.id
      AND r.apply_txid = txid_current()::text AND r.result_record IS NULL
      AND r.policy_revision = p.revision::text AND p.setup_state = 'ready'
      AND r.expires_at > clock_timestamp() AND s.revoked_at IS NULL
      AND s.expires_at > clock_timestamp() AND s.auth_version = u.auth_version
      AND NEW.created_by = OLD.created_by AND NEW.workspace_id = OLD.workspace_id
      AND r.before_row = to_jsonb(OLD) AND r.after_shape = workflow_schedule_review_shape(to_jsonb(NEW))
  ) THEN
    DELETE FROM scheduled_jobs WHERE workflow_id = OLD.id AND workflow_step_run_id IS NULL;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION retire_reviewed_workflow_firing_rows() FROM PUBLIC;

CREATE TRIGGER retire_reviewed_workflow_firing_rows
AFTER UPDATE ON workflows FOR EACH ROW
EXECUTE FUNCTION retire_reviewed_workflow_firing_rows();

COMMIT;

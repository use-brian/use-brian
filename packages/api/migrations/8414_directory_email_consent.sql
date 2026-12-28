BEGIN;
-- Existing credentials lack this explicit, per-membership approval.
ALTER TABLE public.oauth_authorizations ADD COLUMN directory_email_membership_id uuid
  CHECK (directory_email_membership_id IS NULL OR (audience='service' AND scope='read'));

CREATE FUNCTION public.directory_email_consent_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.directory_email_membership_id IS DISTINCT FROM OLD.directory_email_membership_id THEN
    RAISE EXCEPTION 'directory_email_consent_immutable';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.directory_email_consent_guard() FROM PUBLIC;
CREATE TRIGGER directory_email_consent_guard BEFORE UPDATE OF directory_email_membership_id
  ON public.oauth_authorizations FOR EACH ROW EXECUTE FUNCTION public.directory_email_consent_guard();
COMMIT;

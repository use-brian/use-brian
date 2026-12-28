-- A directory-only service cannot acquire business permissions by changing
-- its registration. Revoke and register a new client to change mode.
ALTER TABLE public.external_services ADD COLUMN access_mode text NOT NULL
  DEFAULT 'canonical' CHECK (access_mode IN ('canonical','membership'));

CREATE FUNCTION public.external_service_mode_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.access_mode IS DISTINCT FROM OLD.access_mode THEN
    RAISE EXCEPTION 'external_service_mode_immutable';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.external_service_mode_guard() FROM PUBLIC;
CREATE TRIGGER external_service_mode_guard BEFORE UPDATE ON public.external_services
  FOR EACH ROW EXECUTE FUNCTION public.external_service_mode_guard();

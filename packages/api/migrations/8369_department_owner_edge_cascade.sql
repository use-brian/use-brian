BEGIN;

-- Foreign keys may cascade to edges before deleting the department or its owners.
CREATE OR REPLACE FUNCTION public.guard_department_owner_edge() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF OLD.user_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.department_owners o
       WHERE o.department_id = OLD.department_id AND o.user_id = OLD.user_id) THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM public.workspaces WHERE id = OLD.workspace_id)
       AND EXISTS (SELECT 1 FROM public.users WHERE id = OLD.user_id)
       AND EXISTS (SELECT 1 FROM public.workspace_groups WHERE id = OLD.department_id) THEN
      RAISE EXCEPTION 'department_owner_edge_required';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.clearance <> 'confidential' OR NEW.expires_at IS NOT NULL
     OR NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.department_id <> OLD.department_id THEN
    RAISE EXCEPTION 'department_owner_edge_required';
  END IF;
  RETURN NEW;
END $$;

COMMIT;

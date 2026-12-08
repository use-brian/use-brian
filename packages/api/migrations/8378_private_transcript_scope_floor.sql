-- [COMP:api/private-transcript] A workspace-bound transcript with no explicit
-- session label takes its floor from the admitted messages.
BEGIN;

DO $transcript_floor$
DECLARE
  definition text := pg_get_functiondef('public.capture_private_transcript(uuid,uuid,uuid,integer,integer,integer)'::regprocedure);
  session_floor constant text := 'SELECT coalesce(s.effective_clearance,''internal'') sensitivity UNION ALL';
BEGIN
  IF (length(definition)-length(replace(definition,session_floor,'')))/length(session_floor)<>1
    OR strpos(definition,'private_session_display_parent(w,i,device,version)')=0
    OR strpos(definition,'coalesce(m.sensitivity,s.effective_clearance,''internal'')')=0
  THEN RAISE EXCEPTION 'private_transcript_scope_floor_changed';
  END IF;

  -- Keep explicit session labels and the conservative fallback for unbound
  -- legacy sessions. Each selected row still contributes its own label and
  -- retains the Internal fallback when that row is unclassified.
  EXECUTE replace(definition,session_floor,
    'SELECT coalesce(s.effective_clearance,CASE WHEN s.workspace_id IS NULL THEN ''internal'' ELSE ''public'' END) sensitivity UNION ALL');
END $transcript_floor$;

COMMIT;

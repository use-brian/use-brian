-- [COMP:api/private-transcript] Bound first-dispatch dialogue before reading message bodies.
BEGIN;

-- Share the two direct transcript readers' existing authority and row
-- admission with an exclusive lower and inclusive upper sequence bound.
-- The original display entry points continue to page with no upper bound.
DO $window_readers$
DECLARE
  name text;
  definition text;
  sequence_ref text;
  header constant text := 'page_size integer)';
  lower_bound text;
BEGIN
  FOREACH name IN ARRAY ARRAY['read_private_session_display','read_private_legacy_history'] LOOP
    SELECT pg_get_functiondef(to_regprocedure('public.' || name || '(uuid,uuid,uuid,integer,integer,integer)'))
      INTO STRICT definition;
    sequence_ref := CASE WHEN name='read_private_session_display' THEN 'm.sequence_num' ELSE 'h.sequence_num' END;
    lower_bound := sequence_ref || '>after_sequence';
    IF definition IS NULL
      OR strpos(definition,header)=0 OR strpos(definition,'AS $function$')=0
      OR (length(definition)-length(replace(definition,lower_bound,'')))/length(lower_bound)<>1
      OR strpos(definition,'private_session_display_parent(w,i,device,version)')=0
    THEN RAISE EXCEPTION 'private_transcript_window_reader_changed: %',name;
    END IF;
    EXECUTE replace(replace(definition,header,'page_size integer, through_sequence integer)'),
      lower_bound,lower_bound || ' AND ' || sequence_ref || '<=coalesce(through_sequence,2147483647)
      AND (through_sequence IS NULL OR NOT jsonb_path_exists(m.content,
        ''$[*] ? (@.type == "tool_use" || @.type == "tool_result" || @.type == "host_observation")''))');
    EXECUTE format('REVOKE ALL ON FUNCTION public.%I(uuid,uuid,uuid,integer,integer,integer,integer) FROM PUBLIC',name);
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='app_user') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.%I(uuid,uuid,uuid,integer,integer,integer,integer) FROM app_user',name);
    END IF;

    -- Use the existing header, security, configuration and ABI to keep the
    -- original reader's grants and caller-specific runtime settings intact.
    EXECUTE split_part(definition,'AS $function$',1) || format(
      'AS $read$ BEGIN RETURN public.%I(w,i,device,version,after_sequence,page_size,NULL); END; $read$',name);
  END LOOP;
END $window_readers$;

-- Both transcript captures use the same owner and observation registration.
-- The full reader passes NULL and uses its original page size and selection.
DO $capture_window$
DECLARE
  definition text := pg_get_functiondef('public.capture_private_transcript(uuid,uuid,uuid,integer,integer)'::regprocedure);
  header constant text := 'through_sequence integer)';
  cursor constant text := 'cursor_sequence integer:=0;';
  validation constant text := 'IF through_sequence IS NULL OR through_sequence<0 THEN';
  call_args constant text := 'cursor_sequence,100);';
  legacy_upper_bound constant text := 'AND m.sequence_num<=through_sequence AND m.role';
  manifest_id constant text := 'manifest ? m.id::text';
  modified text;
BEGIN
  IF strpos(definition,header)=0 OR strpos(definition,'AS $function$')=0
    OR strpos(definition,cursor)=0 OR strpos(definition,validation)=0
    OR strpos(definition,legacy_upper_bound)=0
    OR strpos(definition,'private_session_display_parent(w,i,device,version)')=0
    OR (length(definition)-length(replace(definition,call_args,'')))/length(call_args)<>2
    OR (length(definition)-length(replace(definition,manifest_id,'')))/length(manifest_id)<>3
  THEN RAISE EXCEPTION 'private_transcript_window_capture_changed';
  END IF;
  modified := replace(definition,header,'through_sequence integer, after_sequence integer)');
  modified := replace(modified,cursor,'cursor_sequence integer:=coalesce(after_sequence,0);');
  modified := replace(modified,validation,'IF through_sequence IS NULL OR through_sequence<0
    OR (after_sequence IS NOT NULL AND (after_sequence<0 OR through_sequence<=after_sequence
      OR through_sequence-after_sequence>8)) THEN');
  modified := replace(modified,call_args,
    'cursor_sequence,coalesce(through_sequence-after_sequence,100),
      CASE WHEN after_sequence IS NULL THEN NULL ELSE through_sequence END);');
  modified := replace(modified,legacy_upper_bound,
    'AND m.sequence_num>coalesce(after_sequence,0) AND m.sequence_num<=through_sequence
     AND (after_sequence IS NULL OR NOT jsonb_path_exists(m.content,
       ''$[*] ? (@.type == "tool_use" || @.type == "tool_result" || @.type == "host_observation")''))
     AND m.role');
  modified := replace(modified,manifest_id,'m.id IN (SELECT jsonb_object_keys(manifest)::uuid)');
  EXECUTE modified;
  REVOKE ALL ON FUNCTION public.capture_private_transcript(uuid,uuid,uuid,integer,integer,integer) FROM PUBLIC;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='app_user') THEN
    GRANT EXECUTE ON FUNCTION public.capture_private_transcript(uuid,uuid,uuid,integer,integer,integer) TO app_user;
  END IF;
  EXECUTE split_part(definition,'AS $function$',1) ||
    'AS $read$ BEGIN RETURN public.capture_private_transcript(w,i,device,version,through_sequence,NULL); END; $read$';
END $capture_window$;

COMMIT;

-- [COMP:api/native-turn-frame] Readers share recording authority through the protected operation.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;

-- Install the mutation owners and initialize their rows from a single cut of
-- channel configuration. No reader can observe a partially installed protocol.
LOCK TABLE public.channels,public.channel_integrations,public.channel_assistants IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE public.telegram_recording_authority_epochs (
 workspace_id uuid PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
 revision bigint NOT NULL CHECK (revision > 0)
);
ALTER TABLE public.telegram_recording_authority_epochs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.telegram_recording_authority_epochs FROM PUBLIC,app_user;

CREATE FUNCTION public.fence_telegram_recording_authority_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $fence$
DECLARE old_workspace uuid; new_workspace uuid; old_channel uuid; new_channel uuid; parent record; w uuid;
BEGIN
 IF TG_RELID='public.channels'::regclass THEN
  IF TG_OP='UPDATE' AND (OLD.id,OLD.workspace_id,OLD.channel_type,OLD.status,OLD.clearance,OLD.enabled_capabilities)
    IS NOT DISTINCT FROM (NEW.id,NEW.workspace_id,NEW.channel_type,NEW.status,NEW.clearance,NEW.enabled_capabilities)
  THEN RETURN NULL; END IF;
  IF TG_OP<>'INSERT' THEN old_workspace:=OLD.workspace_id; old_channel:=OLD.id; END IF;
  IF TG_OP<>'DELETE' THEN new_workspace:=NEW.workspace_id; new_channel:=NEW.id; END IF;
  IF TG_OP='INSERT' AND NEW.channel_type<>'telegram' THEN RETURN NULL; END IF;
  IF TG_OP='UPDATE' AND OLD.channel_type<>'telegram' AND NEW.channel_type<>'telegram'
    AND (OLD.id,OLD.workspace_id,OLD.status) IS NOT DISTINCT FROM (NEW.id,NEW.workspace_id,NEW.status)
  THEN RETURN NULL; END IF;
  -- Any active parent can contribute an audience through a Telegram integration.
  -- A parent move, status change or deletion must fence even a child that is
  -- newer than the writer's transaction snapshot.
 ELSIF TG_RELID='public.channel_integrations'::regclass THEN
  IF (TG_OP='INSERT' OR OLD.channel_type<>'telegram') AND (TG_OP='DELETE' OR NEW.channel_type<>'telegram') THEN RETURN NULL; END IF;
  IF TG_OP='UPDATE' AND (OLD.id,OLD.channel_id,OLD.channel_type,OLD.status,OLD.bot_user_id,OLD.recording_owner_user_id,OLD.config->'deliveryAudienceBindings')
    IS NOT DISTINCT FROM (NEW.id,NEW.channel_id,NEW.channel_type,NEW.status,NEW.bot_user_id,NEW.recording_owner_user_id,NEW.config->'deliveryAudienceBindings')
  THEN RETURN NULL; END IF;
 ELSIF TG_RELID='public.channel_assistants'::regclass THEN
  IF TG_OP='UPDATE' AND (OLD.id,OLD.channel_id,OLD.assistant_id,OLD.external_surface_id)
    IS NOT DISTINCT FROM (NEW.id,NEW.channel_id,NEW.assistant_id,NEW.external_surface_id)
  THEN RETURN NULL; END IF;
 ELSE
  RAISE EXCEPTION 'unknown_recording_authority_relation';
 END IF;

 IF TG_RELID<>'public.channels'::regclass THEN
  IF TG_OP<>'INSERT' THEN old_channel:=OLD.channel_id; END IF;
  IF TG_OP<>'DELETE' THEN new_channel:=NEW.channel_id; END IF;
  -- A concurrent reparent must not move a child change to a different
  -- workspace after resolution. A cascading parent removal has its own trigger.
  FOR parent IN SELECT c.id,c.workspace_id,c.channel_type FROM public.channels c WHERE c.id IN (old_channel,new_channel)
    ORDER BY c.id FOR SHARE LOOP
   -- Lock the parent before inspecting its type. An in-flight non-Telegram
   -- route edit must finish before a concurrent promotion to Telegram.
   IF TG_RELID='public.channel_assistants'::regclass AND parent.channel_type<>'telegram' THEN CONTINUE; END IF;
   IF parent.id=old_channel THEN old_workspace:=parent.workspace_id; END IF;
   IF parent.id=new_channel THEN new_workspace:=parent.workspace_id; END IF;
  END LOOP;
 END IF;
 FOR w IN SELECT DISTINCT id FROM unnest(ARRAY[old_workspace,new_workspace]) AS target(id)
   WHERE id IS NOT NULL ORDER BY id LOOP
  INSERT INTO public.telegram_recording_authority_epochs AS epoch(workspace_id,revision)
   SELECT id,1 FROM public.workspaces WHERE id=w
   ON CONFLICT (workspace_id) DO UPDATE SET revision=epoch.revision+1;
 END LOOP;
 RETURN NULL;
END $fence$;
REVOKE ALL ON FUNCTION public.fence_telegram_recording_authority_change() FROM PUBLIC,app_user;
CREATE TRIGGER telegram_recording_authority_changed AFTER INSERT OR UPDATE OR DELETE ON public.channels
 FOR EACH ROW EXECUTE FUNCTION public.fence_telegram_recording_authority_change();
CREATE TRIGGER telegram_recording_authority_changed AFTER INSERT OR UPDATE OR DELETE ON public.channel_integrations
 FOR EACH ROW EXECUTE FUNCTION public.fence_telegram_recording_authority_change();
CREATE TRIGGER telegram_recording_authority_changed AFTER INSERT OR UPDATE OR DELETE ON public.channel_assistants
 FOR EACH ROW EXECUTE FUNCTION public.fence_telegram_recording_authority_change();
INSERT INTO public.telegram_recording_authority_epochs(workspace_id,revision)
 SELECT DISTINCT c.workspace_id,1 FROM public.channels c WHERE c.channel_type='telegram'
 OR EXISTS (SELECT 1 FROM public.channel_integrations ci WHERE ci.channel_id=c.id AND ci.channel_type='telegram');

DO $recording_authority_fence_wait$
DECLARE
 member_signature constant text:='conversation_recording_scope(uuid,jsonb)';
 routine constant regprocedure:='public.conversation_recording_scope(uuid,jsonb)'::regprocedure;
 before_sha constant text:='ae25a0941e5bdc6f4190929e8de9dde510bd91a541a1e1b3d3ae36ef5d814cda';
 after_sha constant text:='9f63a11d014b7ea13735ada01fd86aca4912c432ef3ed523ea63e99c04111d7d';
 original pg_proc;
 changed text;
BEGIN
 LOCK TABLE public.native_turn_contract_helpers IN SHARE ROW EXCLUSIVE MODE;
 SELECT * INTO STRICT original FROM pg_proc WHERE oid=routine;
 IF public.native_turn_publication_contract() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
  OR public.native_retained_helpers_current() IS NOT TRUE OR public.native_conversation_conversion_contract() IS NOT TRUE
  OR encode(sha256(convert_to(original.prosrc,'UTF8')),'hex')<>before_sha
  OR NOT EXISTS(SELECT 1 FROM public.native_turn_contract_helpers h WHERE h.signature=member_signature
    AND (h.contract).oid=routine::oid AND (h.contract).prosrc=original.prosrc)
 THEN RAISE EXCEPTION 'recording_authority_fence_predecessor_changed';END IF;

 changed:=original.prosrc;
 changed:=replace(changed,$before$ IF cardinality(channel_ids)=1 THEN
  previous_lock_timeout$before$,$after$ IF cardinality(channel_ids)>0 THEN
  IF (SELECT count(*) FROM pg_trigger WHERE tgname='telegram_recording_authority_changed'
      AND tgfoid='public.fence_telegram_recording_authority_change()'::regprocedure
      AND tgrelid IN ('public.channels'::regclass,'public.channel_integrations'::regclass,'public.channel_assistants'::regclass)
      AND tgenabled='O' AND tgtype=29 AND tgqual IS NULL AND tgnargs=0 AND tgattr=''::int2vector)<>3
     OR NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_class c ON c.oid='public.telegram_recording_authority_epochs'::regclass
        WHERE p.oid='public.fence_telegram_recording_authority_change()'::regprocedure
        AND p.proowner=c.relowner AND p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog, public, pg_temp']
        AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')='0934e5f8383cb8ab1fdb9300c915680bd10392c63e3bb610e9ed4f124c7424c5')
     OR current_setting('session_replication_role')='replica' THEN RETURN false; END IF;
 END IF;
 IF cardinality(channel_ids)=1 THEN
  previous_lock_timeout$after$);
 changed:=replace(changed,$before$ -- The exclusive key lock also fences a new route inserted through its FK.
 IF cardinality(channel_ids)=1 THEN
  lock_wait_ms:=floor(extract(epoch FROM lock_deadline-clock_timestamp())*1000)::integer;
  waiting_for_recording_lock:=true;
  IF lock_wait_ms>0 THEN
   PERFORM set_config('lock_timeout',lock_wait_ms||'ms',true);
   PERFORM id FROM channels WHERE workspace_id=w AND id=channel_ids[1] FOR UPDATE;
  ELSE
   PERFORM id FROM channels WHERE workspace_id=w AND id=channel_ids[1] FOR UPDATE NOWAIT;
  END IF;
  waiting_for_recording_lock:=false;
  PERFORM set_config('lock_timeout',previous_lock_timeout,true);
 ELSE
  PERFORM id FROM channels WHERE workspace_id=w AND id=ANY(channel_ids) ORDER BY id FOR UPDATE NOWAIT;
 END IF;
 PERFORM id FROM channel_integrations WHERE id IN(
  SELECT (p#>>'{integration,id}')::uuid FROM jsonb_each(epochs) parent(key,p)
  UNION SELECT (audience->>'integrationId')::uuid FROM jsonb_each(epochs) parent(key,p)
   CROSS JOIN LATERAL jsonb_array_elements(coalesce(p#>'{audiences}','[]'::jsonb)) audience
 ) ORDER BY id FOR SHARE NOWAIT;
 PERFORM id FROM channel_assistants WHERE channel_id IN(
  SELECT (p#>>'{channel,id}')::uuid FROM jsonb_each(epochs) parent(key,p)
 ) ORDER BY id FOR SHARE NOWAIT;
$before$,$after$ -- All matching bots participate in the same workspace audience. Fence the
 -- authority facts once, including routes/bindings that did not exist yet.
 IF cardinality(channel_ids)>0 THEN
  IF cardinality(channel_ids)=1 THEN
   lock_wait_ms:=floor(extract(epoch FROM lock_deadline-clock_timestamp())*1000)::integer;
   waiting_for_recording_lock:=true;
   IF lock_wait_ms>0 THEN
    PERFORM set_config('lock_timeout',lock_wait_ms||'ms',true);
    PERFORM workspace_id FROM public.telegram_recording_authority_epochs WHERE workspace_id=w FOR SHARE;
   ELSE
    PERFORM workspace_id FROM public.telegram_recording_authority_epochs WHERE workspace_id=w FOR SHARE NOWAIT;
   END IF;
   IF NOT FOUND THEN
    PERFORM set_config('lock_timeout',previous_lock_timeout,true);
    RETURN false;
   END IF;
   waiting_for_recording_lock:=false;
   PERFORM set_config('lock_timeout',previous_lock_timeout,true);
  ELSE
   PERFORM workspace_id FROM public.telegram_recording_authority_epochs WHERE workspace_id=w FOR SHARE NOWAIT;
   IF NOT FOUND THEN RETURN false; END IF;
  END IF;
 END IF;
$after$);
 IF encode(sha256(convert_to(changed,'UTF8')),'hex')<>after_sha
 THEN RAISE EXCEPTION 'recording_authority_fence_successor_changed';END IF;
 EXECUTE replace(pg_get_functiondef(routine),original.prosrc,changed);
 IF (SELECT to_jsonb(p) FROM pg_proc p WHERE p.oid=routine)
  IS DISTINCT FROM jsonb_set(to_jsonb(original),'{prosrc}',to_jsonb(changed))
 THEN RAISE EXCEPTION 'recording_authority_fence_metadata_changed';END IF;
 UPDATE public.native_turn_contract_helpers h
 SET contract=jsonb_populate_record(h.contract,jsonb_build_object('prosrc',changed))
 WHERE h.signature=member_signature;
 IF NOT FOUND OR public.native_turn_contract_witness_refresh() IS NOT TRUE
  OR public.native_turn_publication_contract() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
  OR public.native_retained_helpers_current() IS NOT TRUE OR public.native_conversation_conversion_contract() IS NOT TRUE
 THEN RAISE EXCEPTION 'recording_authority_fence_witness_changed';END IF;
END $recording_authority_fence_wait$;

COMMIT;

/** PostgreSQL merges creation defaults in grantee OID order. The grantor is
 * always the function owner, including for the optional PUBLIC entry. */
export function historicalFunctionExecuteAcl(runtimeId: string, includePublic: boolean): string {
  const grantees = includePublic ? `0::oid,owner_id,${runtimeId}` : `owner_id,${runtimeId}`
  return `ARRAY(SELECT makeaclitem(grantee,owner_id,'EXECUTE',false)
    FROM unnest(ARRAY[${grantees}]) AS roles(grantee) ORDER BY grantee)`
}

/** Both 8051 task triggers were created together, after the 642 intake. The
 * revision trigger's source and binding have never changed. Its pristine ACL
 * distinguishes a retired creation default from separately edited grants.
 * Call inside a verified migration block defining owner_id and owner_grant.
 */
export const taskCreatedAfterLegacyDefault = `EXISTS(
  SELECT FROM pg_proc revision JOIN pg_trigger binding ON binding.tgfoid=revision.oid
   JOIN pg_proc task_source ON task_source.oid=to_regprocedure('public.application_recheck_native_task_sources()')
    WHERE revision.oid=to_regprocedure('public.application_capture_native_task_revision()')
     AND (SELECT count(*) FROM public._migrations WHERE name IN (
       '642_programmatic_intake_binding.sql','8051_application_native_operation_completion.sql'))=2
     AND revision.proowner=owner_id AND revision.proacl=ARRAY[owner_grant]
     AND encode(sha256(convert_to(revision.prosrc,'UTF8')),'hex')='60ff32a1b00f504f06979e54945011a4ba91ae030ea9f718d2bd85ab6d4f8f55'
     AND to_jsonb(revision)-ARRAY['oid','proname','prosrc'] = to_jsonb(task_source)-ARRAY['oid','proname','prosrc']
     AND binding.tgname='application_native_task_revision' AND binding.tgrelid='public.tasks'::regclass
     AND binding.tgtype=17 AND binding.tgenabled='O' AND NOT binding.tgisinternal AND binding.tgparentid=0
     AND binding.tgconstraint=0 AND binding.tgconstrrelid=0 AND binding.tgconstrindid=0
     AND NOT binding.tgdeferrable AND NOT binding.tginitdeferred AND binding.tgnargs=0 AND binding.tgqual IS NULL
     AND binding.tgattr::text='' AND octet_length(binding.tgargs)=0 AND binding.tgoldtable IS NULL AND binding.tgnewtable IS NULL)`

/** The same eight-function roster is checked as a group and again against
 * each source definition before 82980 rebinds any policy. Keep both checks. */
export function conversationTriggerPrivilegesExecutionSql(sql: string): string {
  // 8297 used CREATE OR REPLACE on all three triggers. The two 473
  // definitions can retain the explicit grant while the 749 definition
  // still has its original NULL ACL. Removing a grant by hand leaves a
  // materialized ACL, so it cannot qualify as the younger routine here.
  const gate = ' IF legacy_count<>3 OR applied_successor'
  const revoke = ' REVOKE EXECUTE ON FUNCTION public.prevent_locked_session_context_change(), public.stamp_session_project_label(), public.validate_session_context_binding() FROM app_user;'
  if (sql.split(gate).length !== 2 || sql.split(revoke).length !== 2) {
    throw new Error('82980: historical trigger ACL transition changed')
  }
  sql = sql.replace(gate, ` IF (legacy_count<>3 AND NOT (legacy_count=2
   AND (SELECT count(*) FROM public._migrations WHERE name IN
     ('473_context_principal_bindings.sql','749_project_shared_spaces.sql','81110_legacy_function_execute_privileges.sql'))=3
   AND EXISTS(SELECT FROM pg_proc p WHERE p.oid='public.stamp_session_project_label()'::regprocedure AND p.proacl IS NULL)))
  OR applied_successor`).replace(revoke, ` IF legacy_count=2 THEN
  REVOKE EXECUTE ON FUNCTION public.prevent_locked_session_context_change(), public.validate_session_context_binding() FROM app_user;
 ELSE
${revoke}
 END IF;`)

  const roster = 'bool_and(p.oid IS NOT NULL AND p.proacl IS NOT DISTINCT FROM reviewed.acl)'
  if (sql.split(roster).length !== 2) throw new Error('82980: historical ACL roster changed')
  const orderedRoster = `bool_and(p.oid IS NOT NULL AND p.proacl IS NOT DISTINCT FROM ARRAY(
    SELECT makeaclitem(a.grantee,a.grantor,a.privilege_type,a.is_grantable)
    FROM aclexplode(reviewed.acl) a ORDER BY a.grantee))`
  sql = sql.replace(roster, `(${roster} OR ${orderedRoster})`)

  const tag = '$ordinary_acl_historic$'
  const parts = sql.split(tag)
  if (parts.length !== 3) throw new Error('82980: historical routine checks changed')
  const owner = "makeaclitem(owner_role,owner_role,'EXECUTE',false)"
  const app = "makeaclitem('app_user'::regrole,owner_role,'EXECUTE',false)"
  const publicGrant = "makeaclitem(0,owner_role,'EXECUTE',false),"
  for (const [prefix, count] of [['', 5], [publicGrant, 2]] as const) {
    const appFirst = `actual.proacl IS DISTINCT FROM ARRAY[${prefix}${app},${owner}]`
    const ownerFirst = `actual.proacl IS DISTINCT FROM ARRAY[${prefix}${owner},${app}]`
    if (parts[1].split(appFirst).length !== count + 1) throw new Error('82980: historical routine ACL changed')
    parts[1] = parts[1].replaceAll(appFirst, `(${appFirst} AND ${ownerFirst})`)
  }
  return parts.join(tag)
}

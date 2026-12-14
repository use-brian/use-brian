export const migrations = [
  "8386_project_department_migration_preview.sql",
  "8387_project_department_split_plans.sql",
  "8388_seed_department_projects.sql",
  "8389_automatic_project_department_routing.sql",
  "8390_move_department_project_files.sql",
  "8391_move_department_project_placements.sql",
  "8392_activate_department_project_navigation.sql",
  "8393_manage_department_project_roster.sql",
  "8394_detach_owned_workspace_project_focus.sql",
  "8395_detach_owned_workspace_task_focus.sql",
  "8396_finish_owned_workspace_department_project_cutover.sql",
  "8397_native_department_projects.sql",
  "8398_native_department_personal_chat.sql",
  "8399_department_shared_chat_admission.sql",
  "8400_native_department_workflow_scope.sql"
]
export const migration = migrations.at(-1)
export const departmentTables = [
  "department_project_browse_members",
  "department_project_placements",
  "department_project_roster_events",
  "owned_workspace_department_project_cutovers",
  "owned_workspace_project_focus_cleanup",
  "owned_workspace_project_provision_receipts",
  "owned_workspace_retired_project_audit_events",
  "owned_workspace_retired_project_ids",
  "owned_workspace_task_focus_moves",
  "project_department_split_plans"
]
export function departmentClassification(previous) {
  return {...previous, ledgerCount: previous.ledgerCount + migrations.length, tables: [...previous.tables,
    ...departmentTables.map(table => ({schema:'public', table, ownership:'durable', generatedColumns:[], identityColumns:[], forceRls:false, namedSlots:[]}))]}
}
export const scope = {functions: [
  "application_force_native_task_written_field",
  "application_guard_canonical_task_fields",
  "application_recheck_native_task_sources",
  "capture_native_workflow_scope",
  "create_native_department_project",
  "department_project_browse_allows",
  "detach_owned_workspace_project_focus",
  "detach_owned_workspace_task_focus",
  "finish_owned_workspace_department_project_cutover",
  "guard_native_department_project_floor",
  "guard_native_department_project_roster",
  "guard_native_department_project_scope",
  "guard_parked_department_project",
  "guard_workflow_run_department_context",
  "move_department_project_files",
  "move_department_project_placements",
  "native_department_personal_chat_allows",
  "native_department_project_member",
  "native_department_project_read_floor",
  "native_project_quarantine_governance",
  "owned_workspace_task_focus_move_matches",
  "personal_web_session_scope_allows",
  "prepare_project_department_split",
  "prevent_project_delete",
  "preview_automatic_project_department_routes",
  "preview_project_department_migration",
  "project_shared_audience_allows",
  "project_shared_create",
  "project_shared_update_details",
  "provision_owned_workspace_department_projects",
  "read_department_project_placements",
  "read_department_project_roster",
  "recover_native_quarantined_project",
  "require_department_project_after_cutover",
  "require_native_department_project_capability",
  "require_session_creation_admission",
  "revoke_native_department_project_roster",
  "set_department_project_roster_member",
  "stage_project_department_split",
  "workflow_run_department_allows",
  "workspace_uses_department_projects"
], tables:[...departmentTables,'workspace_projects','project_shared_scopes','workflows'], types:[], triggers:['zzz_department_project_floor','project_shared_members_department_seed_parked','project_shared_owners_department_seed_parked','workspace_project_department_after_cutover','aa_department_project_roster','aa_department_project_owner','department_project_roster_revocation','require_native_department_project_capability']}

// 8397 installs restrictive policies on a catalog-selected family. Bind their
// exact destinations, roles and expressions, not just the trigger functions.
export const floorPoliciesSql = `SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.tablename COLLATE "C"),'[]') AS policies
 FROM pg_catalog.pg_policies p WHERE schemaname='public' AND policyname='native_department_project_content_floor'`

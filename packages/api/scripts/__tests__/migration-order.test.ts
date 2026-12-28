import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { orderMigrationFiles } from '../migration-order.js'

describe('[COMP:api/migration-order] Migration file ordering', () => {
  it('sorts the overlay baseline between the open baseline and numbered open files', () => {
    // The exact fresh-hosted-bootstrap regression: open 285 ALTERs
    // connector_instance, which only overlay 000_overlay_v1 creates. Dir-by-dir
    // apply ran 285 first; the global name-sort must not.
    const ordered = orderMigrationFiles([
      {
        dir: '/open',
        files: ['000_open_schema_v1.sql', '285_connector_credentials_type_gcs.sql'],
      },
      { dir: '/overlay', files: ['000_overlay_v1.sql'] },
    ])
    expect(ordered.map((m) => m.file)).toEqual([
      '000_open_schema_v1.sql',
      '000_overlay_v1.sql',
      '285_connector_credentials_type_gcs.sql',
    ])
    expect(ordered[1]).toEqual({ dir: '/overlay', file: '000_overlay_v1.sql' })
  })

  it('seeds Home after workflow scope and before the released Project cutover', () => {
    const files = [
      '8400_native_department_workflow_scope.sql',
      '8400_z_seed_home_departments.sql',
      '8401_all_workspace_department_project_cutover.sql',
      '8402_finish_interim_workspace_projects.sql',
      '8403_native_publication_proof_projection.sql',
      '8404_recorded_workflow_proposals.sql',
      '8405_workspace_home_department_policy.sql',
      '8406_private_memory_record_lineage.sql',
      '8407_custom_llm_quota_fallback.sql',
      '8408_page_project_placement.sql',
      '8409_personal_qwen_coding_plan.sql',
      '8410_workspace_aliyun_token_plan.sql',
      '8411_batched_external_source_dependencies.sql',
      '8412_model_profile_fallback.sql',
      '8413_external_service_membership.sql',
      '8414_directory_email_consent.sql',
    ]
    expect(orderMigrationFiles([{ dir: '/open', files: [...files].reverse() }]).map(row => row.file)).toEqual(files)
  })

  it('interleaves numbered files from multiple dirs into one sequence', () => {
    const ordered = orderMigrationFiles([
      { dir: '/open', files: ['281_recording_surcharges.sql', '285_goals.sql', '001_doc_brain_sync.sql'] },
      { dir: '/overlay', files: ['283_whatsapp_bot_triggers.sql', '282_wa_auth_state.sql'] },
    ])
    expect(ordered).toEqual([
      { dir: '/open', file: '001_doc_brain_sync.sql' },
      { dir: '/open', file: '281_recording_surcharges.sql' },
      { dir: '/overlay', file: '282_wa_auth_state.sql' },
      { dir: '/overlay', file: '283_whatsapp_bot_triggers.sql' },
      { dir: '/open', file: '285_goals.sql' },
    ])
  })

  it('places the legacy privilege repair before its blocked Memory migration', () => {
    const ordered = orderMigrationFiles([{ dir: '/open', files: [
      '8111_native_memory_statement_visitor.sql',
      '8110_canonical_task_author_delete.sql',
      '81110_legacy_function_execute_privileges.sql',
      '8112_native_feedback_outcome_projection.sql',
    ] }])
    expect(ordered.map(({ file }) => file)).toEqual([
      '8110_canonical_task_author_delete.sql',
      '81110_legacy_function_execute_privileges.sql',
      '8111_native_memory_statement_visitor.sql',
      '8112_native_feedback_outcome_projection.sql',
    ])
  })

  it('places the query-scope privilege repair before native turn requirements', () => {
    const ordered = orderMigrationFiles([{ dir: '/open', files: [
      '8183_native_turn_requirements.sql',
      '8182_native_deferred_late_proof.sql',
      '81830_legacy_query_scope_privileges.sql',
      '8181_feishu_application_notifications.sql',
    ] }])
    expect(ordered.map(({ file }) => file)).toEqual([
      '8181_feishu_application_notifications.sql',
      '8182_native_deferred_late_proof.sql',
      '81830_legacy_query_scope_privileges.sql',
      '8183_native_turn_requirements.sql',
    ])
  })

  it('places the dependency-guard rebake before native turn shared publication', () => {
    const ordered = orderMigrationFiles([{ dir: '/open', files: [
      '8188_native_turn_shared_publication.sql',
      '8184_native_query_policy_compilation.sql',
      '81850_legacy_dependency_guard_rebake.sql',
      '8183_native_turn_requirements.sql',
    ] }])
    expect(ordered.map(({ file }) => file)).toEqual([
      '8183_native_turn_requirements.sql',
      '8184_native_query_policy_compilation.sql',
      '81850_legacy_dependency_guard_rebake.sql',
      '8188_native_turn_shared_publication.sql',
    ])
  })

  it('places the legacy queue privilege repair before publication invalidation', () => {
    const ordered = orderMigrationFiles([{ dir: '/open', files: [
      '8195_native_publication_invalidation_contract.sql',
      '8190_native_turn_query_contract.sql',
      '81940_legacy_queue_privileges.sql',
      '8189_native_query_formula_compilation.sql',
    ] }])
    expect(ordered.map(({ file }) => file)).toEqual([
      '8189_native_query_formula_compilation.sql',
      '8190_native_turn_query_contract.sql',
      '81940_legacy_queue_privileges.sql',
      '8195_native_publication_invalidation_contract.sql',
    ])
  })

  it('places the publication privilege repair after the released queue repair and before 8195', () => {
    const files = [
      '8195_native_publication_invalidation_contract.sql',
      '81941_legacy_publication_privileges.sql',
      '81940_legacy_queue_privileges.sql',
      '8190_native_turn_query_contract.sql',
    ]
    expect(orderMigrationFiles([{ dir: '/open', files }]).map(({ file }) => file)).toEqual([
      '8190_native_turn_query_contract.sql',
      '81940_legacy_queue_privileges.sql',
      '81941_legacy_publication_privileges.sql',
      '8195_native_publication_invalidation_contract.sql',
    ])
    // This is a new repair, not a rename or rewrite of the applied queue repair.
    const sql = readFileSync(new URL('../../migrations/81941_legacy_publication_privileges.sql', import.meta.url), 'utf8')
    expect(sql).toContain("name='8195_native_publication_invalidation_contract.sql'")
  })

  it('repairs embedded legacy ACL snapshots after live ACL repair and before 8195', () => {
    const files = [
      '8195_native_publication_invalidation_contract.sql',
      '81942_legacy_dependency_acl_snapshots.sql',
      '81941_legacy_publication_privileges.sql',
      '81940_legacy_queue_privileges.sql',
    ]
    expect(orderMigrationFiles([{ dir: '/open', files }]).map(({ file }) => file)).toEqual([
      '81940_legacy_queue_privileges.sql',
      '81941_legacy_publication_privileges.sql',
      '81942_legacy_dependency_acl_snapshots.sql',
      '8195_native_publication_invalidation_contract.sql',
    ])
  })

  it('ignores non-sql files', () => {
    const ordered = orderMigrationFiles([
      { dir: '/open', files: ['001_a.sql', 'README.md', '.DS_Store'] },
    ])
    expect(ordered).toEqual([{ dir: '/open', file: '001_a.sql' }])
  })

  it('restores skill revision owner access before the authored-root backfill', () => {
    const files = [
      '8221_workspace_mcp_oauth.sql',
      '8220_authored_skill_scope_roots.sql',
      '82200_skill_scope_owner_access.sql',
      '8219_workspace_mcp_context_selection.sql',
    ]
    expect(orderMigrationFiles([{ dir: '/open', files }]).map(({ file }) => file)).toEqual([
      '8219_workspace_mcp_context_selection.sql',
      '82200_skill_scope_owner_access.sql',
      '8220_authored_skill_scope_roots.sql',
      '8221_workspace_mcp_oauth.sql',
    ])
  })

  it('throws on a duplicate filename across dirs', () => {
    expect(() =>
      orderMigrationFiles([
        { dir: '/open', files: ['282_wa_auth_state.sql'] },
        { dir: '/overlay', files: ['282_wa_auth_state.sql'] },
      ]),
    ).toThrow(/globally unique/)
  })

  it('uses real pg_policy catalog columns in the WhatsApp migration', () => {
    const sql = readFileSync(
      new URL('../../migrations/329_whatsapp_byon_runtime.sql', import.meta.url),
      'utf8',
    )
    expect(sql).toContain("polrelid = 'public.ingest_rules'::regclass")
    expect(sql).toContain("polname = 'ingest_rules_member'")
    expect(sql).not.toMatch(/FROM pg_policy WHERE (?:schemaname|tablename|policyname)/)
  })
})

/** Content-free, fixed SQL adapters. No source-content readers or whole-row JSON.
 * xmin detects any row rewrite without fetching bodies; reconciliation is evidence,
 * never an admission barrier or permission to activate a mode. */
import {createHash} from 'node:crypto'
import {z} from 'zod'
import type {PoolClient} from 'pg'
import {withCommandReviewTransaction} from './command-review.js'
import {WorkspaceAccessError} from './policy.js'
import {SCOPE_REVIEW_SOURCE_ADAPTERS, SCOPE_REVIEW_REGISTRY_REVISION} from './scope-review-registry.js'

/** Only fixed table and column names from this allowlist enter the statement. */
function workspaceRowMetadata(table: string, columns: string): string {
  const fields = columns.split(' ').map(column => `'${column}',r.${column}`).join(',')
  return `SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object(${fields}) AS metadata FROM ${table} r WHERE r.workspace_id=$1`
}

const queries: Readonly<Record<string,string>> = Object.freeze({
  memory: workspaceRowMetadata('memories',
    'id assistant_id user_id scope created_at updated_at workspace_id sensitivity created_by_user_id ' +
    'created_by_assistant_id valid_to retracted_at compartments project_ids scope_version scope_held'),
  entity: workspaceRowMetadata('entities',
    'id kind sensitivity user_id assistant_id workspace_id created_by_user_id created_by_assistant_id ' +
    'valid_to retracted_at created_at updated_at compartments project_ids scope_version scope_held'),
  entity_link: workspaceRowMetadata('entity_links',
    'id source_kind source_id target_id valid_to retracted_at sensitivity user_id assistant_id ' +
    'workspace_id created_at compartments updated_at project_ids scope_version scope_held'),
  task: workspaceRowMetadata('tasks',
    'id workspace_id status parent_id created_at updated_at sensitivity user_id assistant_id ' +
    'created_by_user_id created_by_assistant_id valid_to retracted_at compartments project_ids ' +
    'scope_version scope_held'),
  workspace_file: workspaceRowMetadata('workspace_files',
    'id workspace_id sensitivity created_by_user_id created_by_assistant_id created_at updated_at user_id ' +
    'assistant_id valid_to retracted_at compartments project_ids scope_version scope_held'),
  "episode": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'source_kind',r.source_kind,'status',r.status,'sensitivity',r.sensitivity,'user_id',r.user_id,'assistant_id',r.assistant_id,'workspace_id',r.workspace_id,'created_by_user_id',r.created_by_user_id,'created_by_assistant_id',r.created_by_assistant_id,'created_at',r.created_at,'compartments',r.compartments,'project_ids',r.project_ids,'scope_version',r.scope_version,'scope_held',r.scope_held)||jsonb_build_object('programmatic_batch_id',r.programmatic_batch_id) AS metadata FROM episodes r WHERE r.workspace_id=$1",
  knowledge_entry: workspaceRowMetadata('knowledge_entries',
    'id workspace_id source_id created_by created_at updated_at sensitivity compartments project_ids ' +
    'scope_version scope_held'),
  kb_chunk: workspaceRowMetadata('kb_chunks',
    'id sensitivity user_id assistant_id workspace_id created_by_user_id created_by_assistant_id valid_to ' +
    'retracted_at created_at updated_at compartments project_ids scope_version scope_held'),
  "crm_event": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'status',r.status,'created_at',r.created_at,'scope_held',r.scope_held,'scope_version',r.scope_version,'scope_source.workspaceId',r.scope_source->'workspaceId','scope_source.userId',r.scope_source->'userId','scope_source.assistantId',r.scope_source->'assistantId','scope_source.sensitivity',r.scope_source->'sensitivity','scope_source.compartments',r.scope_source->'compartments','scope_source.projectIds',r.scope_source->'projectIds','scope_source.resourceKind',r.scope_source->'resourceKind','scope_source.resourceId',r.scope_source->'resourceId','scope_source.version',r.scope_source->'version','scope_source.held',r.scope_source->'held') AS metadata FROM crm_domain_event_outbox r WHERE r.workspace_id=$1",
  "memory_verification": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'action',r.action,'created_at',r.created_at,'scope_version',r.scope_version,'scope_held',r.scope_held,'source_scope.workspaceId',r.source_scope->'workspaceId','source_scope.userId',r.source_scope->'userId','source_scope.assistantId',r.source_scope->'assistantId','source_scope.sensitivity',r.source_scope->'sensitivity','source_scope.compartments',r.source_scope->'compartments','source_scope.projectIds',r.source_scope->'projectIds','source_scope.resourceKind',r.source_scope->'resourceKind','source_scope.resourceId',r.source_scope->'resourceId','source_scope.version',r.source_scope->'version','source_scope.held',r.source_scope->'held') AS metadata FROM memory_verifications r WHERE r.workspace_id=$1",
  "brain_verification": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'target_id',r.target_id,'workspace_id',r.workspace_id,'action',r.action,'created_at',r.created_at,'scope_version',r.scope_version,'scope_held',r.scope_held,'source_scope.workspaceId',r.source_scope->'workspaceId','source_scope.userId',r.source_scope->'userId','source_scope.assistantId',r.source_scope->'assistantId','source_scope.sensitivity',r.source_scope->'sensitivity','source_scope.compartments',r.source_scope->'compartments','source_scope.projectIds',r.source_scope->'projectIds','source_scope.resourceKind',r.source_scope->'resourceKind','source_scope.resourceId',r.source_scope->'resourceId','source_scope.version',r.source_scope->'version','source_scope.held',r.source_scope->'held') AS metadata FROM brain_verifications r WHERE r.workspace_id=$1",
  "correction_audit": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'action',r.action,'created_at',r.created_at,'scope_version',r.scope_version,'scope_held',r.scope_held,'source_scope.workspaceId',r.source_scope->'workspaceId','source_scope.userId',r.source_scope->'userId','source_scope.assistantId',r.source_scope->'assistantId','source_scope.sensitivity',r.source_scope->'sensitivity','source_scope.compartments',r.source_scope->'compartments','source_scope.projectIds',r.source_scope->'projectIds','source_scope.resourceKind',r.source_scope->'resourceKind','source_scope.resourceId',r.source_scope->'resourceId','source_scope.version',r.source_scope->'version','source_scope.held',r.source_scope->'held') AS metadata FROM correction_audit r WHERE r.workspace_id=$1",
  "session_message": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'session_id',r.session_id,'role',r.role,'created_at',r.created_at,'workspace_id',r.workspace_id,'user_id',r.user_id,'assistant_id',r.assistant_id,'sensitivity',r.sensitivity,'compartments',r.compartments,'project_ids',r.project_ids,'scope_version',r.scope_version,'scope_held',r.scope_held) AS metadata FROM session_messages r JOIN sessions parent ON parent.id=r.session_id WHERE coalesce(r.workspace_id,parent.workspace_id)=$1",
  "feedback_event": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'user_id',r.user_id,'assistant_id',r.assistant_id,'session_id',r.session_id,'created_at',r.created_at,'workspace_id',r.workspace_id,'sensitivity',r.sensitivity,'compartments',r.compartments,'project_ids',r.project_ids,'scope_version',r.scope_version,'scope_held',r.scope_held) AS metadata FROM analytics_events r LEFT JOIN assistants parent ON parent.id=r.assistant_id WHERE coalesce(r.workspace_id,parent.workspace_id)=$1 AND r.event_name='feedback_negative'",
  workspace_skill_revision: workspaceRowMetadata('workspace_skill_scope_revisions',
    'id workspace_id user_id assistant_id sensitivity compartments project_ids scope_version scope_held ' +
    'created_at'),
  file_cache: workspaceRowMetadata('file_cache',
    'id session_id created_at expires_at workspace_id user_id assistant_id sensitivity compartments ' +
    'project_ids scope_held'),
  "file_segment": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'user_id',r.user_id,'assistant_id',r.assistant_id,'sensitivity',r.sensitivity,'compartments',r.compartments,'valid_to',r.valid_to,'retracted_at',r.retracted_at,'created_by_user_id',r.created_by_user_id,'created_at',r.created_at,'project_ids',r.project_ids)||jsonb_build_object('scope_version',r.scope_version,'scope_held',r.scope_held,'file_id',r.file_id,'segment_index',r.segment_index) AS metadata FROM file_segments r WHERE r.workspace_id=$1",
  "recording": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'kind',r.kind,'status',r.status,'user_id',r.user_id,'assistant_id',r.assistant_id,'sensitivity',r.sensitivity,'compartments',r.compartments,'created_by_user_id',r.created_by_user_id,'created_at',r.created_at,'updated_at',r.updated_at,'valid_to',r.valid_to,'retracted_at',r.retracted_at,'project_ids',r.project_ids)||jsonb_build_object('scope_version',r.scope_version,'scope_held',r.scope_held,'media_file_id',r.media_file_id,'transcript_file_id',r.transcript_file_id) AS metadata FROM recordings r WHERE r.workspace_id=$1",
  "transcript_segment": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'user_id',r.user_id,'assistant_id',r.assistant_id,'sensitivity',r.sensitivity,'compartments',r.compartments,'valid_to',r.valid_to,'retracted_at',r.retracted_at,'created_by_user_id',r.created_by_user_id,'created_at',r.created_at,'project_ids',r.project_ids,'kind',r.kind)||jsonb_build_object('scope_version',r.scope_version,'scope_held',r.scope_held,'recording_id',r.recording_id,'segment_index',r.segment_index) AS metadata FROM transcript_segments r WHERE r.workspace_id=$1",
  entity_instance: workspaceRowMetadata('entity_instances',
    'id workspace_id created_at created_by last_edited_at sensitivity user_id assistant_id compartments ' +
    'project_ids'),
  blueprint_record: workspaceRowMetadata('blueprint_records',
    'id workspace_id status source_kind source_id sensitivity page_id created_by created_at updated_at ' +
    'compartments project_ids'),
  "office_artifact": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'owner_user_id',r.owner_user_id,'sensitivity',r.sensitivity,'compartments',r.compartments,'lifecycle_state',r.lifecycle_state,'archived_at',r.archived_at,'created_at',r.created_at,'updated_at',r.updated_at,'project_ids',r.project_ids,'expires_at',r.expires_at)||jsonb_build_object('mode',r.mode,'family',r.family,'creator_user_id',r.creator_user_id,'default_workspace_role',r.default_workspace_role,'visibility_user_ids',r.visibility_user_ids,'visibility_assistant_ids',r.visibility_assistant_ids,'pdf_intake_state',r.pdf_intake_state,'pdf_intake_source_count',jsonb_array_length(r.pdf_intake_sources)) AS metadata FROM office_artifacts r WHERE r.workspace_id=$1",
  workspace_members: workspaceRowMetadata('workspace_members', 'id workspace_id user_id role clearance compartments team_scope_mode'),
  "assistants": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'owner_user_id',r.owner_user_id,'created_at',r.created_at,'updated_at',r.updated_at,'workspace_id',r.workspace_id,'clearance',r.clearance,'kind',r.kind,'compartments',r.compartments,'default_compartments',r.default_compartments,'team_scope_mode',r.team_scope_mode,'default_workspace_group_id',r.default_workspace_group_id,'project_scope_mode',r.project_scope_mode,'default_project_id',r.default_project_id,'capture_profile_id',r.capture_profile_id,'context_binding_origin',r.context_binding_origin)||jsonb_build_object('transfer_requires_certification',true) AS metadata FROM assistants r WHERE r.workspace_id=$1",
  workspace_groups: workspaceRowMetadata('workspace_groups', 'id workspace_id created_by created_at kind status compartment_key read_all updated_at'),
  teamspaces: workspaceRowMetadata('teamspaces', 'id workspace_id sensitivity created_by created_at updated_at workspace_group_id'),
  "saved_views": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'created_by',r.created_by,'created_at',r.created_at,'updated_at',r.updated_at,'clearance',r.clearance,'teamspace_id',r.teamspace_id,'project_id',r.project_id)||jsonb_build_object('version',r.version,'parent_page_id',r.parent_page_id,'nest_parent_id',r.nest_parent_id,'brain_sync_enabled',r.brain_sync_enabled,'linked_recording_id',r.linked_recording_id) AS metadata FROM saved_views r WHERE r.workspace_id=$1",
  "sessions": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'assistant_id',r.assistant_id,'user_id',r.user_id,'status',r.status,'created_at',r.created_at,'max_sensitivity',r.max_sensitivity,'visibility',r.visibility,'workspace_id',r.workspace_id,'effective_clearance',r.effective_clearance,'context_group_id',r.context_group_id,'context_project_id',r.context_project_id,'context_compartments',r.context_compartments,'context_locked_at',r.context_locked_at,'context_binding_origin',r.context_binding_origin)||jsonb_build_object('mode',r.mode,'channel_type',r.channel_type,'app_origin',r.app_origin) AS metadata FROM sessions r WHERE r.workspace_id=$1",
  "brain_keys": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'scope',r.scope,'status',r.status,'created_by',r.created_by,'created_at',r.created_at,'max_clearance',r.max_clearance,'context_group_id',r.context_group_id,'context_project_id',r.context_project_id,'capture_assistant_id',r.capture_assistant_id,'capture_profile_id',r.capture_profile_id,'context_binding_origin',r.context_binding_origin)||jsonb_build_object('capture_intake_revision',r.capture_intake_revision,'admitted_compartments',r.admitted_compartments,'admitted_project_ids',r.admitted_project_ids,'configuration_bound',r.configuration_session_id IS NOT NULL,'configuration_actor',s.user_id,'configuration_expires_at',s.expires_at,'configuration_revoked_at',s.revoked_at) AS metadata FROM brain_keys r LEFT JOIN auth_sessions s ON s.id=r.configuration_session_id AND EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=r.workspace_id AND m.user_id=s.user_id) WHERE r.workspace_id=$1",
  "connector_instance": "SELECT r.id::text AS id,r.xmin::text AS row_version,CASE WHEN r.workspace_id=$1 THEN jsonb_build_object('id',r.id,'scope',r.scope,'user_id',r.user_id,'workspace_id',r.workspace_id,'sensitivity',r.sensitivity,'connected',r.connected,'ingestion_enabled',r.ingestion_enabled,'created_by',r.created_by,'created_at',r.created_at,'updated_at',r.updated_at,'compartments',r.compartments,'project_ids',r.project_ids,'context_binding_origin',r.context_binding_origin,'setup_version',r.setup_version,'setup_managed',r.setup_managed)||jsonb_build_object('ingest_workspace_id',r.ingest_workspace_id,'provider',r.provider) ELSE jsonb_build_object('id',r.id,'workspace_id',$1::uuid,'exposure_only',true,'requires_owner_binding_review',true,'provider',r.provider,'connected',r.connected,'ingest_into_workspace',r.ingest_workspace_id=$1,'granted_to_workspace',EXISTS(SELECT 1 FROM connector_grant g WHERE g.connector_instance_id=r.id AND g.target_type='workspace' AND g.target_id=$1)) END AS metadata FROM connector_instance r WHERE (r.workspace_id=$1 OR r.ingest_workspace_id=$1 OR EXISTS(SELECT 1 FROM connector_grant g WHERE g.connector_instance_id=r.id AND g.target_type='workspace' AND g.target_id=$1))",
  "pending_ingest_batches": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'rule_id',r.rule_id,'created_at',r.created_at,'compartments',r.compartments,'project_ids',r.project_ids,'assistant_id',r.assistant_id,'scope_binding_origin',r.scope_binding_origin,'scope_held',r.scope_held)||jsonb_build_object('episode_sensitivity',r.episode_sensitivity,'fires_at',r.fires_at,'processed_at',r.processed_at)||jsonb_build_object('source',r.source,'event_count',jsonb_array_length(r.events),'producer_binding_count',jsonb_array_length(jsonb_path_query_array(r.events,'$[*].producerBinding'))) AS metadata FROM pending_ingest_batches r WHERE r.workspace_id=$1",
  episode_extraction_runs: workspaceRowMetadata('episode_extraction_runs',
    'id workspace_id episode_id extraction_state application_state source_scope_version user_id ' +
    'assistant_id created_by_user_id created_by_assistant_id sensitivity compartments project_ids ' +
    'scope_held created_at updated_at'),
  "workflows": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'created_by',r.created_by,'enabled',r.enabled,'created_at',r.created_at,'updated_at',r.updated_at,'lifecycle_state',r.lifecycle_state,'context_group_id',r.context_group_id,'context_project_id',r.context_project_id,'authoring_authority.version',r.authoring_authority->'version','authoring_authority.assistantId',r.authoring_authority->'assistantId','authoring_authority.ceiling.workspaceId',r.authoring_authority#>'{ceiling,workspaceId}','authoring_authority.ceiling.userId',r.authoring_authority#>'{ceiling,userId}','authoring_authority.ceiling.clearance',r.authoring_authority#>'{ceiling,clearance}','authoring_authority.ceiling.compartments',r.authoring_authority#>'{ceiling,compartments}','authoring_authority.ceiling.mutationCompartments',r.authoring_authority#>'{ceiling,mutationCompartments}','authoring_authority.ceiling.projectIds',r.authoring_authority#>'{ceiling,projectIds}','authoring_authority.ceiling.visibilityAssistantIds',r.authoring_authority#>'{ceiling,visibilityAssistantIds}') AS metadata FROM workflows r WHERE r.workspace_id=$1",
  "goals": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'status',r.status,'created_by_user_id',r.created_by_user_id,'created_at',r.created_at,'updated_at',r.updated_at,'context_group_id',r.context_group_id,'context_project_id',r.context_project_id,'authoring_authority.version',r.authoring_authority->'version','authoring_authority.assistantId',r.authoring_authority->'assistantId','authoring_authority.ceiling.workspaceId',r.authoring_authority#>'{ceiling,workspaceId}','authoring_authority.ceiling.userId',r.authoring_authority#>'{ceiling,userId}','authoring_authority.ceiling.clearance',r.authoring_authority#>'{ceiling,clearance}','authoring_authority.ceiling.compartments',r.authoring_authority#>'{ceiling,compartments}','authoring_authority.ceiling.mutationCompartments',r.authoring_authority#>'{ceiling,mutationCompartments}','authoring_authority.ceiling.projectIds',r.authoring_authority#>'{ceiling,projectIds}','authoring_authority.ceiling.visibilityAssistantIds',r.authoring_authority#>'{ceiling,visibilityAssistantIds}')||jsonb_build_object('parent_goal_id',r.parent_goal_id,'origin_session_id',r.origin_session_id) AS metadata FROM goals r WHERE r.workspace_id=$1",
  "workflow_runs": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'workflow_id',r.workflow_id,'workspace_id',r.workspace_id,'status',r.status,'context_group_id',r.context_group_id,'context_project_id',r.context_project_id,'context_compartments',r.context_compartments,'context_project_ids',r.context_project_ids,'privacy_lineage_version',r.privacy_lineage_version,'privacy_erased',r.privacy_erased,'source_goal_id',r.source_goal_id,'execution_authority.version',r.execution_authority->'version','execution_authority.assistantId',r.execution_authority->'assistantId','execution_authority.ceiling.workspaceId',r.execution_authority#>'{ceiling,workspaceId}','execution_authority.ceiling.userId',r.execution_authority#>'{ceiling,userId}','execution_authority.ceiling.clearance',r.execution_authority#>'{ceiling,clearance}','execution_authority.ceiling.compartments',r.execution_authority#>'{ceiling,compartments}','execution_authority.ceiling.mutationCompartments',r.execution_authority#>'{ceiling,mutationCompartments}','execution_authority.ceiling.projectIds',r.execution_authority#>'{ceiling,projectIds}','execution_authority.ceiling.visibilityAssistantIds',r.execution_authority#>'{ceiling,visibilityAssistantIds}')||jsonb_build_object('started_at',r.started_at,'finished_at',r.finished_at,'trigger_page_id',r.trigger_page_id)||jsonb_build_object('execution_authority.workflowAuthoringAuthority.version',r.execution_authority#>'{workflowAuthoringAuthority,version}','execution_authority.workflowAuthoringAuthority.assistantId',r.execution_authority#>'{workflowAuthoringAuthority,assistantId}','execution_authority.workflowAuthoringAuthority.ceiling.workspaceId',r.execution_authority#>'{workflowAuthoringAuthority,ceiling,workspaceId}','execution_authority.workflowAuthoringAuthority.ceiling.userId',r.execution_authority#>'{workflowAuthoringAuthority,ceiling,userId}','execution_authority.workflowAuthoringAuthority.ceiling.clearance',r.execution_authority#>'{workflowAuthoringAuthority,ceiling,clearance}','execution_authority.workflowAuthoringAuthority.ceiling.compartments',r.execution_authority#>'{workflowAuthoringAuthority,ceiling,compartments}','execution_authority.workflowAuthoringAuthority.ceiling.mutationCompartments',r.execution_authority#>'{workflowAuthoringAuthority,ceiling,mutationCompartments}','execution_authority.workflowAuthoringAuthority.ceiling.projectIds',r.execution_authority#>'{workflowAuthoringAuthority,ceiling,projectIds}','execution_authority.workflowAuthoringAuthority.ceiling.visibilityAssistantIds',r.execution_authority#>'{workflowAuthoringAuthority,ceiling,visibilityAssistantIds}','execution_authority.sourceGoal.authoringAuthority.version',r.execution_authority#>'{sourceGoal,authoringAuthority,version}','execution_authority.sourceGoal.authoringAuthority.assistantId',r.execution_authority#>'{sourceGoal,authoringAuthority,assistantId}','execution_authority.sourceGoal.authoringAuthority.ceiling.workspaceId',r.execution_authority#>'{sourceGoal,authoringAuthority,ceiling,workspaceId}','execution_authority.sourceGoal.authoringAuthority.ceiling.userId',r.execution_authority#>'{sourceGoal,authoringAuthority,ceiling,userId}','execution_authority.sourceGoal.authoringAuthority.ceiling.clearance',r.execution_authority#>'{sourceGoal,authoringAuthority,ceiling,clearance}','execution_authority.sourceGoal.authoringAuthority.ceiling.compartments',r.execution_authority#>'{sourceGoal,authoringAuthority,ceiling,compartments}','execution_authority.sourceGoal.authoringAuthority.ceiling.mutationCompartments',r.execution_authority#>'{sourceGoal,authoringAuthority,ceiling,mutationCompartments}','execution_authority.sourceGoal.authoringAuthority.ceiling.projectIds',r.execution_authority#>'{sourceGoal,authoringAuthority,ceiling,projectIds}','execution_authority.sourceGoal.authoringAuthority.ceiling.visibilityAssistantIds',r.execution_authority#>'{sourceGoal,authoringAuthority,ceiling,visibilityAssistantIds}') AS metadata FROM workflow_runs r WHERE r.workspace_id=$1",
  workspace_access_grants: workspaceRowMetadata('workspace_access_grants',
    'id workspace_id beneficiary_kind beneficiary_id target_team_id operation starts_at expires_at ' +
    'created_at revoked_at'),
  member_compartment_grants: workspaceRowMetadata('member_compartment_grants', 'id workspace_id grantee_user_id compartment_key action grantor_user_id granted_at'),
  "programmatic_capture_profiles": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'enabled',r.enabled,'created_by',r.created_by,'created_at',r.created_at,'updated_at',r.updated_at)||jsonb_build_object('intake_binding.actor',r.intake_binding#>'{actor}','intake_binding.policyRevision',r.intake_binding#>'{policyRevision}','intake_binding.sensitivity',r.intake_binding#>'{sensitivity}','intake_binding.compartments',r.intake_binding#>'{compartments}','intake_binding.projectIds',r.intake_binding#>'{projectIds}','intake_binding.visibility',r.intake_binding#>'{visibility}','configuration_bound',r.intake_binding IS NOT NULL,'configuration_expires_at',s.expires_at,'configuration_revoked_at',s.revoked_at) AS metadata FROM programmatic_capture_profiles r LEFT JOIN auth_sessions s ON s.id::text=r.intake_binding->>'session' AND s.user_id::text=r.intake_binding->>'actor' AND EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=r.workspace_id AND m.user_id=s.user_id) WHERE r.workspace_id=$1",
  scope_derivations: workspaceRowMetadata('scope_derivations',
    'id workspace_id resource_kind resource_id resource_version user_id assistant_id sensitivity ' +
    'compartments project_ids source_policy_revision created_at'),
  "scope_resource_states": "SELECT r.resource_kind||':'||r.resource_id::text AS id, r.xmin::text AS row_version, jsonb_build_object('workspace_id',r.workspace_id,'resource_kind',r.resource_kind,'resource_id',r.resource_id,'resource_version',r.resource_version,'review_state',r.review_state,'classification_revision',r.classification_revision,'updated_at',r.updated_at) AS metadata FROM scope_resource_states r WHERE r.workspace_id=$1",
  "scope_derivation_sources": "SELECT r.derivation_id::text||':'||r.source_kind||':'||r.source_id::text AS id, r.xmin::text AS row_version, jsonb_build_object('workspace_id',r.workspace_id,'derivation_id',r.derivation_id,'source_kind',r.source_kind,'source_id',r.source_id,'source_version',r.source_version) AS metadata FROM scope_derivation_sources r WHERE r.workspace_id=$1",
  "assistant_project_grants": "SELECT r.assistant_id::text||':'||r.project_id::text AS id, r.xmin::text AS row_version, jsonb_build_object('assistant_id',r.assistant_id,'project_id',r.project_id,'added_at',r.added_at) AS metadata FROM assistant_project_grants r JOIN assistants parent ON parent.id=r.assistant_id WHERE parent.workspace_id=$1",
  "connector_grant": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'connector_instance_id',r.connector_instance_id,'target_type',r.target_type,'target_id',r.target_id,'granted_by_user_id',r.granted_by_user_id,'granted_at',r.granted_at,'compartments',r.compartments,'project_ids',r.project_ids,'context_binding_origin',r.context_binding_origin,'setup_version',r.setup_version) AS metadata FROM connector_grant r JOIN connector_instance parent ON parent.id=r.connector_instance_id WHERE (parent.workspace_id=$1 OR (r.target_type='workspace' AND r.target_id=$1))",
  "ingest_rules": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'connector_instance_id',r.connector_instance_id,'created_at',r.created_at,'compartments',r.compartments,'project_ids',r.project_ids,'capture_profile_id',r.capture_profile_id,'scope_binding_origin',r.scope_binding_origin,'scope_binding_mode',r.scope_binding_mode)||jsonb_build_object('episode_sensitivity',r.episode_sensitivity,'routing_mode',r.routing_mode)||jsonb_build_object('source',r.source) AS metadata FROM ingest_rules r LEFT JOIN connector_instance c ON c.id=r.connector_instance_id LEFT JOIN programmatic_capture_profiles p ON p.id=r.capture_profile_id WHERE (c.workspace_id=$1 OR c.ingest_workspace_id=$1 OR p.workspace_id=$1)",
  "scheduled_jobs": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'assistant_id',r.assistant_id,'user_id',r.user_id,'enabled',r.enabled,'created_at',r.created_at,'updated_at',r.updated_at,'workflow_id',r.workflow_id,'context_group_id',r.context_group_id,'context_project_id',r.context_project_id,'context_compartments',r.context_compartments,'context_project_ids',r.context_project_ids)||jsonb_build_object('view_id',r.view_id,'workflow_step_run_id',r.workflow_step_run_id,'next_run_at',r.next_run_at,'last_run_at',r.last_run_at) AS metadata FROM scheduled_jobs r JOIN assistants parent ON parent.id=r.assistant_id WHERE parent.workspace_id=$1",
  "assistant_chat_links": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'assistant_id',r.assistant_id,'status',r.status,'created_by',r.created_by,'created_at',r.created_at,'revoked_at',r.revoked_at) AS metadata FROM assistant_chat_links r JOIN assistants parent ON parent.id=r.assistant_id WHERE parent.workspace_id=$1",
  "page_grants": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'page_id',r.page_id,'principal_type',r.principal_type,'principal_ref',CASE WHEN r.principal_type IN('user','group','workspace','published') THEN r.principal_ref ELSE NULL END,'role',r.role,'created_by',r.created_by,'expires_at',r.expires_at,'revoked_at',r.revoked_at,'created_at',r.created_at) AS metadata FROM page_grants r JOIN saved_views parent ON parent.id=r.page_id WHERE parent.workspace_id=$1",
  "workspace_group_members": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'group_id',r.group_id,'user_id',r.user_id,'added_at',r.added_at) AS metadata FROM workspace_group_members r JOIN workspace_groups parent ON parent.id=r.group_id WHERE parent.workspace_id=$1",
  "workspace_group_assistants": "SELECT r.group_id::text||':'||r.assistant_id::text AS id, r.xmin::text AS row_version, jsonb_build_object('group_id',r.group_id,'assistant_id',r.assistant_id,'added_at',r.added_at) AS metadata FROM workspace_group_assistants r JOIN workspace_groups parent ON parent.id=r.group_id WHERE parent.workspace_id=$1",
  "workspace_group_compartment_grants": "SELECT r.group_id::text||':'||r.compartment_key AS id, r.xmin::text AS row_version, jsonb_build_object('group_id',r.group_id,'compartment_key',r.compartment_key,'granted_by_user_id',r.granted_by_user_id,'created_at',r.created_at) AS metadata FROM workspace_group_compartment_grants r JOIN workspace_groups parent ON parent.id=r.group_id WHERE parent.workspace_id=$1",
  "assistant_connector_grants": "SELECT r.id::text AS id, r.xmin::text AS row_version, jsonb_build_object('id',r.id,'assistant_id',r.assistant_id,'connector_id',r.connector_id,'read_allowed',r.read_allowed,'allowed_actions',r.allowed_actions,'granted_by_user_id',r.granted_by_user_id,'granted_at',r.granted_at,'updated_at',r.updated_at) AS metadata FROM assistant_connector_grants r JOIN assistants parent ON parent.id=r.assistant_id WHERE parent.workspace_id=$1",
  "teamspace_members": "SELECT r.teamspace_id::text||':'||r.user_id::text AS id, r.xmin::text AS row_version, jsonb_build_object('teamspace_id',r.teamspace_id,'user_id',r.user_id,'added_at',r.added_at) AS metadata FROM teamspace_members r JOIN teamspaces parent ON parent.id=r.teamspace_id WHERE parent.workspace_id=$1",
  "workspace_access_requests": "SELECT r.id::text AS id,r.xmin::text AS row_version,jsonb_build_object('id',r.id,'requester_user_id',r.requester_user_id,'beneficiary_kind',r.beneficiary_kind,'beneficiary_id',r.beneficiary_id,'target_team_id',r.target_team_id,'operation',r.operation,'starts_at',r.starts_at,'expires_at',r.expires_at,'request_expires_at',r.request_expires_at,'policy_revision',r.policy_revision,'status',r.status) AS metadata FROM workspace_access_requests r WHERE r.workspace_id=$1",
  "workspace_invitations": "SELECT r.id::text AS id,r.xmin::text AS row_version,jsonb_build_object('id',r.id,'role',r.role,'invited_by_user_id',r.invited_by_user_id,'expires_at',r.expires_at,'accepted_at',r.accepted_at,'accepted_by_user_id',r.accepted_by_user_id) AS metadata FROM workspace_invitations r WHERE r.workspace_id=$1",
  "office_artifact_grants": "SELECT r.artifact_id::text||':'||r.user_id::text AS id,r.xmin::text AS row_version,jsonb_build_object('artifact_id',r.artifact_id,'user_id',r.user_id,'role',r.role,'granted_by',r.granted_by,'granted_at',r.granted_at,'revoked_at',r.revoked_at) AS metadata FROM office_artifact_grants r WHERE r.workspace_id=$1",
  "channel_trusted_access_grants": "SELECT r.integration_id::text||':'||r.user_id::text AS id,r.xmin::text AS row_version,jsonb_build_object('integration_id',r.integration_id,'user_id',r.user_id,'provider',r.provider,'created_at',r.created_at) AS metadata FROM channel_trusted_access_grants r WHERE r.workspace_id=$1",
  "connector_pending_setups": "SELECT r.id::text AS id,r.xmin::text AS row_version,jsonb_build_object('id',r.id,'actor_user_id',r.actor_user_id,'provider',r.provider,'policy_revision',r.policy_revision,'status',r.status,'version',r.version,'expires_at',r.expires_at) AS metadata FROM connector_pending_setups r WHERE r.workspace_id=$1",
  "workflow_step_runs": "SELECT r.id::text AS id,r.xmin::text AS row_version,jsonb_build_object('id',r.id,'run_id',r.run_id,'step_id',r.step_id,'step_type',r.step_type,'status',r.status,'started_at',r.started_at,'finished_at',r.finished_at) AS metadata FROM workflow_step_runs r JOIN workflow_runs parent ON parent.id=r.run_id WHERE parent.workspace_id=$1",
  "api_keys": "SELECT r.id::text AS id,r.xmin::text AS row_version,jsonb_build_object('id',r.id,'assistant_id',r.assistant_id,'scope',r.scope,'audience',r.audience,'anonymous_context',r.anonymous_context,'status',r.status,'created_by',r.created_by,'created_at',r.created_at) AS metadata FROM api_keys r JOIN assistants parent ON parent.id=r.assistant_id WHERE parent.workspace_id=$1",
  "workspace_knowledge_sources": "SELECT r.id::text AS id,r.xmin::text AS row_version,jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'source_type',r.source_type,'connector_instance_id',r.connector_instance_id,'configured_by_user_id',r.configured_by_user_id,'binding_sensitivity',r.binding_sensitivity,'binding_compartments',r.binding_compartments,'binding_project_ids',r.binding_project_ids,'binding_version',r.binding_version,'binding_held',r.binding_held,'sync_lease_until',r.sync_lease_until,'sync_dirty',r.sync_dirty,'last_synced_at',r.last_synced_at,'default_sensitivity',r.default_sensitivity,'sync_claimed',r.sync_run_id IS NOT NULL) AS metadata FROM workspace_knowledge_sources r WHERE r.workspace_id=$1",
  "knowledge_source": "SELECT r.id::text AS id,r.xmin::text AS row_version,jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'source_type',r.source_type,'connector_instance_id',r.connector_instance_id,'configured_by_user_id',r.configured_by_user_id,'binding_sensitivity',r.binding_sensitivity,'binding_compartments',r.binding_compartments,'binding_project_ids',r.binding_project_ids,'binding_version',r.binding_version,'binding_held',r.binding_held,'sync_lease_until',r.sync_lease_until,'sync_dirty',r.sync_dirty,'last_synced_at',r.last_synced_at,'default_sensitivity',r.default_sensitivity,'sync_claimed',r.sync_run_id IS NOT NULL) AS metadata FROM workspace_knowledge_sources r WHERE r.workspace_id=$1",
  "workspace_file_uploads": "SELECT r.id::text AS id,r.xmin::text AS row_version,jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'acting_user_id',r.acting_user_id,'assistant_id',r.assistant_id,'file_id',r.file_id,'status',r.status,'expires_at',r.expires_at,'completed_at',r.completed_at,'parts_deleted_at',r.parts_deleted_at,'created_at',r.created_at,'updated_at',r.updated_at,'admission_binding.workspaceId',r.admission_binding#>'{workspaceId}','admission_binding.userId',r.admission_binding#>'{userId}','admission_binding.assistantId',r.admission_binding#>'{assistantId}','admission_binding.sensitivity',r.admission_binding#>'{sensitivity}','admission_binding.compartments',r.admission_binding#>'{compartments}','admission_binding.projectIds',r.admission_binding#>'{projectIds}','admission_binding.ready',r.admission_binding#>'{ready}','admission_binding.executingAssistantId',r.admission_binding#>'{executingAssistantId}') AS metadata FROM workspace_file_uploads r WHERE r.workspace_id=$1",
  "workspace_file_session_bindings": "SELECT r.file_id::text AS id,r.xmin::text AS row_version,jsonb_build_object('file_id',r.file_id,'artifact_id',r.artifact_id,'workspace_id',r.workspace_id,'owner_user_id',r.owner_user_id,'bound_scope.workspaceId',r.bound_scope#>'{workspaceId}','bound_scope.userId',r.bound_scope#>'{userId}','bound_scope.assistantId',r.bound_scope#>'{assistantId}','bound_scope.sensitivity',r.bound_scope#>'{sensitivity}','bound_scope.compartments',r.bound_scope#>'{compartments}','bound_scope.projectIds',r.bound_scope#>'{projectIds}') AS metadata FROM workspace_file_session_bindings r WHERE r.workspace_id=$1",
  "office_generation_jobs": "SELECT r.id::text AS id,r.xmin::text AS row_version,jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'artifact_id',r.artifact_id,'initiated_by_user_id',r.initiated_by_user_id,'assistant_id',r.assistant_id,'job_kind',r.job_kind,'status',r.status,'stage',r.stage,'template_version_id',r.template_version_id,'base_artifact_version',r.base_artifact_version,'checkpoint_version',r.checkpoint_version,'attempt',r.attempt,'lease_expires_at',r.lease_expires_at,'cancel_requested_at',r.cancel_requested_at,'next_attempt_at',r.next_attempt_at,'started_at',r.started_at,'completed_at',r.completed_at,'created_at',r.created_at,'updated_at',r.updated_at,'authority_projection.sensitivity',r.authority_projection#>'{sensitivity}','authority_projection.visibilityUserIds',r.authority_projection#>'{visibilityUserIds}','authority_projection.visibilityAssistantIds',r.authority_projection#>'{visibilityAssistantIds}','authority_projection.compartments',r.authority_projection#>'{compartments}','authority_projection.projectIds',r.authority_projection#>'{projectIds}','authority_projection.compartmentGrant',r.authority_projection#>'{compartmentGrant}','authority_projection.projectGrant',r.authority_projection#>'{projectGrant}','authority_projection.creationBinding.protocol',r.authority_projection#>'{creationBinding,protocol}','authority_projection.creationBinding.actorUserId',r.authority_projection#>'{creationBinding,actorUserId}','authority_projection.creationBinding.workspaceId',r.authority_projection#>'{creationBinding,workspaceId}','authority_projection.creationBinding.policyRevision',r.authority_projection#>'{creationBinding,policyRevision}','authority_projection.creationBinding.implicitContext',r.authority_projection#>'{creationBinding,implicitContext}','authority_projection.creationBinding.executionAdapter',r.authority_projection#>'{creationBinding,executionAdapter}','lease_claimed',r.lease_token IS NOT NULL) AS metadata FROM office_generation_jobs r WHERE r.workspace_id=$1",
  "office_generation_file_bindings": "SELECT r.file_id::text AS id,r.xmin::text AS row_version,jsonb_build_object('file_id',r.file_id,'artifact_id',r.artifact_id,'workspace_id',r.workspace_id,'job_id',r.job_id) AS metadata FROM office_generation_file_bindings r WHERE r.workspace_id=$1",
  "office_artifact_sources": "SELECT r.id::text AS id,r.xmin::text AS row_version,jsonb_build_object('id',r.id,'artifact_id',r.artifact_id,'artifact_version_id',r.artifact_version_id,'workspace_id',r.workspace_id,'source_kind',r.source_kind,'source_id',r.source_id,'source_version',r.source_version,'sensitivity',r.sensitivity,'visibility_user_ids',r.visibility_user_ids,'visibility_assistant_ids',r.visibility_assistant_ids,'required_compartments',r.required_compartments,'retracted_at',r.retracted_at,'created_at',r.created_at) AS metadata FROM office_artifact_sources r WHERE r.workspace_id=$1",
  "connector_rotation_attempts": "SELECT r.instance_id::text||':'||r.ctid::text AS id,r.xmin::text AS row_version,jsonb_build_object('instance_id',r.instance_id,'status',r.status,'created_at',r.created_at) AS metadata FROM connector_rotation_attempts r JOIN connector_instance c ON c.id=r.instance_id WHERE (c.workspace_id=$1 OR c.ingest_workspace_id=$1 OR EXISTS(SELECT 1 FROM connector_grant g WHERE g.connector_instance_id=c.id AND g.target_type='workspace' AND g.target_id=$1))",
  "connector_setup_rotation_receipts": "SELECT r.instance_id::text AS id,r.xmin::text AS row_version,jsonb_build_object('instance_id',r.instance_id,'transaction_id',r.transaction_id,'expected_version',r.expected_version) AS metadata FROM connector_setup_rotation_receipts r JOIN connector_instance c ON c.id=r.instance_id WHERE (c.workspace_id=$1 OR c.ingest_workspace_id=$1 OR EXISTS(SELECT 1 FROM connector_grant g WHERE g.connector_instance_id=c.id AND g.target_type='workspace' AND g.target_id=$1))",
  "office_pdf_intake_sources": "SELECT r.id::text||':'||s.ordinality::text AS id,r.xmin::text AS row_version,jsonb_build_object('artifact_id',r.id,'kind',s.value->'kind','resource_id',s.value->'resourceId','workspace_id',r.workspace_id,'state',r.pdf_intake_state) AS metadata FROM office_artifacts r CROSS JOIN LATERAL jsonb_array_elements(r.pdf_intake_sources) WITH ORDINALITY s(value,ordinality) WHERE r.workspace_id=$1",
  "programmatic_batch_producer_bindings": "SELECT r.id::text||':'||b.n::text AS id,r.xmin::text AS row_version,jsonb_build_object('batch_id',r.id,'workspace_id',r.workspace_id,'rule_id',r.rule_id,'assistant_id',r.assistant_id,'scope_held',r.scope_held,'principal_kind',r.events->b.n->'principalKind','principal_id',r.events->b.n->'principalId','binding_present',(r.events->b.n) ? 'producerBinding','producer_binding.keyRevision',r.events->b.n#>'{producerBinding,keyRevision}','producer_binding.profileId',r.events->b.n#>'{producerBinding,profileId}','producer_binding.ruleId',r.events->b.n#>'{producerBinding,ruleId}','producer_binding.assistantId',r.events->b.n#>'{producerBinding,assistantId}') AS metadata FROM pending_ingest_batches r CROSS JOIN LATERAL generate_series(0,jsonb_array_length(r.events)-1) b(n) WHERE r.workspace_id=$1 AND r.source='programmatic'",
  "programmatic_capture_receipts": "SELECT r.id::text AS id,r.xmin::text AS row_version,jsonb_build_object('id',r.id,'workspace_id',r.workspace_id,'principal_kind',r.principal_kind,'principal_id',r.principal_id,'rule_id',r.rule_id,'batch_id',r.batch_id,'status',r.status,'created_at',r.created_at,'updated_at',r.updated_at) AS metadata FROM programmatic_capture_receipts r WHERE r.workspace_id=$1",
  "recording_intake_bindings": "SELECT r.recording_id::text AS id,r.xmin::text AS row_version,jsonb_build_object('recording_id',r.recording_id,'workspace_id',r.workspace_id,'file_id',r.file_id,'file_version',r.file_version) AS metadata FROM recording_intake_bindings r WHERE r.workspace_id=$1",
  "goal_task_source_authority": "SELECT r.task_id::text AS id,r.xmin::text AS row_version,jsonb_build_object('task_id',r.task_id,'workspace_id',r.workspace_id,'goal_id',r.goal_id,'proof.userId',r.proof#>'{userId}','proof.workspaceId',r.proof#>'{workspaceId}','proof.assistantId',r.proof#>'{assistantId}','proof.taskId',r.proof#>'{taskId}','proof.contextGroupId',r.proof#>'{contextGroupId}','proof.contextProjectId',r.proof#>'{contextProjectId}','proof.authority.version',r.proof#>'{authority,version}','proof.authority.assistantId',r.proof#>'{authority,assistantId}','proof.authority.ceiling.workspaceId',r.proof#>'{authority,ceiling,workspaceId}','proof.authority.ceiling.userId',r.proof#>'{authority,ceiling,userId}','proof.authority.ceiling.clearance',r.proof#>'{authority,ceiling,clearance}','proof.authority.ceiling.compartments',r.proof#>'{authority,ceiling,compartments}','proof.authority.ceiling.mutationCompartments',r.proof#>'{authority,ceiling,mutationCompartments}','proof.authority.ceiling.projectIds',r.proof#>'{authority,ceiling,projectIds}','proof.authority.ceiling.visibilityAssistantIds',r.proof#>'{authority,ceiling,visibilityAssistantIds}','live_task_version',t.scope_version,'live_task_held',t.scope_held,'live_task_valid_to',t.valid_to,'live_task_retracted_at',t.retracted_at,'snapshot_version_unavailable',true) AS metadata FROM goal_task_source_authority r LEFT JOIN tasks t ON t.id=r.task_id AND t.workspace_id=r.workspace_id WHERE r.workspace_id=$1",
})

export const MIGRATION_INVENTORY_MANIFEST = createHash('sha256').update(JSON.stringify({
  version: 3, registry: SCOPE_REVIEW_REGISTRY_REVISION, queries, capabilities: SCOPE_REVIEW_SOURCE_ADAPTERS,
})).digest('hex')
export const MIGRATION_INVENTORY_FAMILIES = Object.freeze([...new Set([...Object.keys(queries),...Object.keys(SCOPE_REVIEW_SOURCE_ADAPTERS)])])
export const migrationInventoryInput = z.object({family:z.enum(MIGRATION_INVENTORY_FAMILIES as [string,...string[]])}).strict()
function fail(code:string,status=409):never{throw new WorkspaceAccessError(code,status)}
async function authorize(c:PoolClient,w:string,u:string,p:string){
  if(![w,u,p].every(id=>z.string().uuid().safeParse(id).success))fail('invalid_command',400)
  // Same workspace -> policy -> dependents order as canonical management.
  await c.query('SELECT id FROM workspaces WHERE id=$1 FOR SHARE',[w])
  if(!(await c.query("SELECT 1 FROM workspace_members WHERE workspace_id=$1 AND user_id=$2 AND role IN('owner','admin') FOR SHARE",[w,u])).rowCount)fail('admin_required',403)
  const policy=(await c.query("SELECT revision::text, encode(sha256(convert_to(to_jsonb(p)::text,'UTF8')),'hex') AS fingerprint FROM workspace_access_policies p WHERE workspace_id=$1 FOR SHARE",[w])).rows[0]
  const plan=(await c.query('SELECT actor_user_id,status,policy_revision::text,expires_at>clock_timestamp() AS live FROM workspace_access_migration_plans WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[w,p])).rows[0]
  if(!plan)fail('not_found',404)
  if(plan.actor_user_id!==u)fail('migration_actor_required',403)
  return {policy,plan}
}
/** Repeated hash anti-join, not UUID high-water: every page checks the entire key
 * space using metadata only. LIMIT bounds durable changes to 50, including deletes.
 * A zero-diff observation is per-family/per-statement, NEVER global completion.
 * No locks survive this call. Statement timeout makes large workspaces fail closed.
 */
export async function inspectMigrationInventory(w:string,u:string,p:string,input:unknown){
  const parsed=migrationInventoryInput.safeParse(input)
  if(!parsed.success)fail('invalid_command',400)
  const family=parsed.data.family
  return withCommandReviewTransaction(async c=>{
    await c.query("SET LOCAL statement_timeout='5s'")
    const {policy,plan}=await authorize(c,w,u,p)
    if(['paused','cancelled','completed'].includes(plan.status))fail('migration_not_active')
    if(!plan.live)fail('migration_expired')
    if(!policy||plan.policy_revision!==policy.revision)fail('access_policy_conflict')
    const checkpoint=(await c.query('SELECT manifest_version,policy_fingerprint FROM workspace_access_inventory_checkpoints WHERE workspace_id=$1 AND plan_id=$2 AND family=$3 FOR UPDATE',[w,p,family])).rows[0]
    if(checkpoint&&(checkpoint.manifest_version!==MIGRATION_INVENTORY_MANIFEST||checkpoint.policy_fingerprint!==policy.fingerprint))fail('migration_inventory_stale')
    await c.query(`INSERT INTO workspace_access_inventory_checkpoints(workspace_id,plan_id,family,manifest_version,policy_fingerprint)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[w,p,family,MIGRATION_INVENTORY_MANIFEST,policy.fingerprint])
    await c.query('SAVEPOINT inventory_page')
    let rows: {id:string;metadata:Record<string,unknown>;fingerprint:string;deleted:boolean}[]=[]
    let coverageBlocker:string|null=null
    try{
      if(!queries[family])throw Object.assign(new Error('inventory_family_unavailable'),{code:'42P01'})
      rows=(await c.query(`WITH live AS MATERIALIZED (
        SELECT id,metadata,encode(sha256(convert_to(jsonb_build_array(row_version,metadata)::text,'UTF8')),'hex') AS fingerprint
        FROM (${queries[family]}) projection
      ), differences AS (
        SELECT l.id,l.metadata,l.fingerprint,false AS deleted FROM live l
        LEFT JOIN workspace_access_inventory_snapshots s ON s.workspace_id=$1 AND s.plan_id=$2 AND s.family=$3 AND s.subject_id=l.id
        WHERE s.subject_id IS NULL OR s.deleted OR s.source_fingerprint<>l.fingerprint
        UNION ALL
        SELECT s.subject_id,'{}'::jsonb,s.source_fingerprint,true FROM workspace_access_inventory_snapshots s
        WHERE s.workspace_id=$1 AND s.plan_id=$2 AND s.family=$3 AND NOT s.deleted
          AND NOT EXISTS(SELECT 1 FROM live l WHERE l.id=s.subject_id)
      ), saved AS (
        INSERT INTO workspace_access_inventory_snapshots
          (workspace_id,plan_id,family,subject_id,metadata,source_fingerprint,deleted,policy_fingerprint,manifest_version)
        SELECT $1,$2,$3,id,metadata,fingerprint,deleted,$4,$5 FROM differences ORDER BY id LIMIT 50
        ON CONFLICT(plan_id,family,subject_id) DO UPDATE
        SET metadata=excluded.metadata,source_fingerprint=excluded.source_fingerprint,deleted=excluded.deleted,
          observed_at=clock_timestamp(),policy_fingerprint=excluded.policy_fingerprint,manifest_version=excluded.manifest_version
        RETURNING subject_id AS id,metadata,source_fingerprint AS fingerprint,deleted
      ) SELECT * FROM saved ORDER BY id`,[w,p,family,policy.fingerprint,MIGRATION_INVENTORY_MANIFEST])).rows
      if(['scope_derivation_sources','office_artifact_sources'].includes(family)){
        const unknown=await c.query(`SELECT 1 FROM (${queries[family]}) projection
          WHERE NOT (metadata->>'source_kind'=ANY($2::text[])) LIMIT 1`,[w,Object.keys(SCOPE_REVIEW_SOURCE_ADAPTERS)])
        if(unknown.rowCount)coverageBlocker='inventory_source_kind_remediation_unavailable'
      }
      await c.query('RELEASE SAVEPOINT inventory_page')
    }catch(error){
      await c.query('ROLLBACK TO SAVEPOINT inventory_page')
      const code=(error as {code?:string}).code
      if(!['42P01','42703','42883','42501','57014'].includes(code??''))throw error
      rows=[];coverageBlocker=code==='57014'?'inventory_query_budget_exceeded':'inventory_family_unavailable'
    }
    const checkpointResult=(await c.query(`UPDATE workspace_access_inventory_checkpoints
      SET pages=pages+1,changed_rows=changed_rows+$4,quiet_at=CASE WHEN $4=0 AND $5::text IS NULL THEN clock_timestamp() ELSE NULL END,
        coverage_blocker=$5,updated_at=clock_timestamp() WHERE workspace_id=$1 AND plan_id=$2 AND family=$3 RETURNING *`,[w,p,family,rows.length,coverageBlocker])).rows[0]
    const now=(await c.query('SELECT clock_timestamp() AS now')).rows[0].now as Date
    const canonical=SCOPE_REVIEW_SOURCE_ADAPTERS[family as keyof typeof SCOPE_REVIEW_SOURCE_ADAPTERS]
    return {planId:p,family,manifestVersion:MIGRATION_INVENTORY_MANIFEST,policyFingerprint:policy.fingerprint,
      policyRevision:policy.revision,serverNow:now.toISOString(),checkpoint:checkpointResult,rows,
      pageCounts:{changed:rows.length,deleted:rows.filter(r=>r.deleted).length,
        expired:rows.filter(r=>typeof r.metadata.expires_at==='string'&&new Date(r.metadata.expires_at)<=now).length},
      allowedActions:canonical?.actions??[],unsupportedActions:canonical?(['confirm_general','assign_team','consolidate_default','hold'] as const).filter(action=>!canonical.actions.includes(action)):['migration_remediation_unavailable'],
      coverageBlocker,quiet:!coverageBlocker&&rows.length===0,hasMore:!!coverageBlocker||rows.length>0,
      inventoryComplete:false,finalizationBlockers:['live_admission_barrier_required','cross_family_closure_required'],
      families:MIGRATION_INVENTORY_FAMILIES}
  })
}

export const migrationInventoryPageInput=migrationInventoryInput.extend({after:z.string().min(1).max(512).optional()})
/** Browse durable observations after restart, including tombstones. These are not
 * live resources; expiry counts are recalculated with this response's DB clock. */
export async function getMigrationInventory(w:string,u:string,p:string,input:unknown){
  const parsed=migrationInventoryPageInput.safeParse(input)
  if(!parsed.success)fail('invalid_command',400)
  return withCommandReviewTransaction(async c=>{
    await c.query("SET LOCAL statement_timeout='5s'")
    const {policy,plan}=await authorize(c,w,u,p)
    const {family,after}=parsed.data
    const checkpoints=(await c.query('SELECT * FROM workspace_access_inventory_checkpoints WHERE workspace_id=$1 AND plan_id=$2 ORDER BY family',[w,p])).rows
    const rows=(await c.query(`SELECT subject_id AS id,metadata,source_fingerprint AS fingerprint,deleted,observed_at,
      policy_fingerprint,manifest_version FROM workspace_access_inventory_snapshots
      WHERE workspace_id=$1 AND plan_id=$2 AND family=$3 AND ($4::text IS NULL OR subject_id>$4)
      ORDER BY subject_id LIMIT 50`,[w,p,family,after??null])).rows
    const now=(await c.query('SELECT clock_timestamp() AS now')).rows[0].now as Date
    const stale=!policy||plan.policy_revision!==policy.revision||checkpoints.some(cp=>cp.policy_fingerprint!==policy.fingerprint||cp.manifest_version!==MIGRATION_INVENTORY_MANIFEST)
    return {planId:p,family,rows,checkpoints,serverNow:now.toISOString(),planStatus:plan.status,
      manifestVersion:MIGRATION_INVENTORY_MANIFEST,policyFingerprint:policy?.fingerprint??null,
      nextAfter:rows.length===50?rows[rows.length-1].id:null,
      pageCounts:{total:rows.length,deleted:rows.filter(r=>r.deleted).length,
        expired:rows.filter(r=>typeof r.metadata.expires_at==='string'&&new Date(r.metadata.expires_at)<=now).length},
      stale,inventoryComplete:false,finalizationBlockers:['live_admission_barrier_required','cross_family_closure_required'],
      families:MIGRATION_INVENTORY_FAMILIES.map(f=>({family:f,coverageBlocker:!queries[f]?'inventory_family_unavailable':checkpoints.find(cp=>cp.family===f)?.coverage_blocker??(!checkpoints.some(cp=>cp.family===f)?'inventory_family_uninspected':!checkpoints.find(cp=>cp.family===f)?.quiet_at?'inventory_family_reconciliation_pending':null)}))}
  })
}

/** Fixed-table barrier for the short finalization transaction. A per-family
 * quiet page never calls this or claims global closure. Permission tables and
 * source lineage join the canonical manifest's concrete storage tables. */
export async function lockOrganizationCutoverInventory(c:PoolClient) {
  await c.query('LOCK TABLE public.workspaces IN EXCLUSIVE MODE')
  const names=new Set(['workspaces','workspace_access_policies','workspace_members','assistants','users','auth_sessions',
    'workspace_groups','workspace_group_members','workspace_group_assistants','workspace_group_compartment_grants',
    'workspace_access_grants','workspace_access_requests','department_edges','department_owners',
    'scope_derivation_sources','scope_derivation_outputs','resource_scope_dependencies','scope_review_states','workspace_scope_reviews'])
  for(const sql of Object.values(queries)) for(const match of sql.matchAll(/\b(?:FROM|JOIN)\s+([a-z_][a-z_0-9]*)/gi))names.add(match[1]!)
  const tables=(await c.query<{name:string}>(`SELECT quote_ident(n.nspname)||'.'||quote_ident(t.relname) AS name
    FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname='public' AND t.relkind IN ('r','p') AND t.relname=ANY($1::text[]) ORDER BY t.relname`,[[...names]])).rows
  if(!tables.length)fail('cutover_inventory_schema_missing')
  await c.query(`LOCK TABLE ${tables.map(row=>row.name).join(',')} IN SHARE ROW EXCLUSIVE MODE`)
}

export const CUTOVER_RETAINED_TABLES = Object.freeze({
  memory: 'memories', task: 'tasks', entity: 'entities', entity_link: 'entity_links',
  workspace_file: 'workspace_files', episode: 'episodes', knowledge_entry: 'knowledge_entries',
  kb_chunk: 'kb_chunks', office_artifact: 'office_artifacts',
})

/** One globally frozen, content-free inventory. The caller owns the barrier and
 * transaction until the audited policy transition and receipt both commit. */
export async function organizationCutoverInventory(c:PoolClient,w:string) {
  const families=await fingerprintOrganizationFamilies(c,w,MIGRATION_INVENTORY_FAMILIES)
  return {manifestVersion:MIGRATION_INVENTORY_MANIFEST,families,
    fingerprint:createHash('sha256').update(JSON.stringify(families)).digest('hex')}
}

/** Postwrite proof covers exactly the families the cutover receipt records. */
export async function organizationCutoverRetainedInventory(c:PoolClient,w:string) {
  return fingerprintOrganizationFamilies(c,w,Object.keys(CUTOVER_RETAINED_TABLES))
}

async function fingerprintOrganizationFamilies(c:PoolClient,w:string,selection:readonly string[]) {
  if(selection.some(family=>!queries[family]))fail('cutover_inventory_family_unavailable')
  const deadline=performance.now()+10_000
  const families:Array<{family:string;count:string;fingerprint:string}>=[]
  const checkBudget=()=>{if(performance.now()>deadline)fail('cutover_busy')}
  for(const family of [...selection].sort()) {
    checkBudget()
    // The caller holds the writer barrier and owns the transaction. A cursor
    // bounds API memory without discarding provenance after an arbitrary count.
    // Keep exactly the previous string_agg encoding for existing review hashes.
    await c.query(`DECLARE organization_cutover_records NO SCROLL CURSOR FOR
      SELECT id||':'||row_version||':'||metadata::text AS record
      FROM (${queries[family]}) records ORDER BY id`,[w])
    const hash=createHash('sha256')
    let count=0n
    while(true) {
      checkBudget()
      const {rows}=await c.query<{record:string}>('FETCH FORWARD 500 FROM organization_cutover_records')
      checkBudget()
      for(const row of rows) {
        if(count>0n)hash.update('\n')
        hash.update(row.record)
        count++
      }
      if(rows.length<500)break
    }
    await c.query('CLOSE organization_cutover_records')
    checkBudget()
    families.push({family,count:count.toString(),fingerprint:hash.digest('hex')})
  }
  return families
}

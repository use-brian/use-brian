/** Explicit physical projections and subject attribution. [COMP:crm/privacy-export]
 * Update the matching spec and real-database coverage test when changing a domain.
 */
export type CrmPrivacyScope = 'workspace' | 'contact'
export type CrmPrivacyClassification = 'included' | 'redacted' | 'excluded'
export type CrmPrivacyCoverageEntry = {
  domain:string
  columns:readonly string[]
  excludedColumns:readonly string[]
  workspaceWhere:string
  workspacePredicate?:string
  subjectWhere:string|null
  subjectRedactions:Record<string,string>
  transforms:Record<string,string>
  orderBy:string
  reason:string
}

const campaignPrivacyEntry = (
  domain: string,
  columns: readonly string[],
  subjectWhere: string | null,
  excludedColumns: readonly string[] = [],
  subjectRedactions: Record<string, string> = {},
  orderBy = 't.id',
): CrmPrivacyCoverageEntry => ({
  domain, columns, excludedColumns, workspaceWhere: 'true', subjectWhere,
  subjectRedactions, transforms: {}, orderBy,
  reason: subjectWhere
    ? 'Native campaign evidence is exported with explicit subject attribution and private replay material removed.'
    : 'Workspace campaign configuration or aggregate evidence has no safe single-subject projection.',
})

const CAMPAIGN_PRIVACY_COVERAGE: readonly CrmPrivacyCoverageEntry[] = [
  campaignPrivacyEntry('campaigns', ['id','workspace_id','owner_user_id','name','objective','state','timezone','primary_conversion_kind','starts_at','ends_at','version','created_at','updated_at','archived_at'], null),
  campaignPrivacyEntry('campaign_placements', ['id','workspace_id','campaign_id','session_id','channel','placement_kind','placement_key','sending_account_ref','approved_revision','publication_reference','published_at','dispatch_id','created_by','created_at','updated_at'], null),
  campaignPrivacyEntry('campaign_links', ['id','workspace_id','campaign_id','placement_id','public_id','destination_url','destination_hash','utm_snapshot','created_by','enabled','created_at','updated_at','disabled_at'], null, ['destination_hash']),
  campaignPrivacyEntry('campaign_sites', ['id','workspace_id','public_id','name','allowed_origins','conversion_definitions','storage_mode','cookie_domain','site_group_key','raw_retention_days','aggregate_retention_months','enabled','version','created_by','created_at','updated_at'], null),
  campaignPrivacyEntry('campaign_site_credentials', ['id','workspace_id','site_id','key_prefix','secret_hash','grants','created_by','created_at','revoked_at'], null, ['secret_hash']),
  campaignPrivacyEntry('campaign_events', ['id','workspace_id','site_id','event_id','request_fingerprint','event_type','evidence_level','link_id','session_key','visitor_key','occurred_at','received_at','page_path','referrer_origin','utm_snapshot','metadata','is_test','bot_class','classification_version','expires_at'],
    `t.session_key IN(SELECT l.session_key FROM campaign_subject_links l WHERE l.workspace_id=$1 AND l.contact_id=$2 AND l.session_key IS NOT NULL)`,
    ['request_fingerprint'], { request_fingerprint: 'NULL' }),
  campaignPrivacyEntry('campaign_subject_links', ['id','workspace_id','site_id','session_key','contact_id','application_subject_kind','application_subject_id','source','purpose_key','evidence','linked_at','erased_at'], 't.contact_id=$2'),
  campaignPrivacyEntry('campaign_conversions', ['id','workspace_id','site_id','conversion_kind','external_outcome_id','request_fingerprint','occurred_at','evidence_level','subject_link_id','contact_id','deal_id','attribution_snapshot','value_minor','currency','metadata','is_test','created_at'],
    't.contact_id=$2 OR t.subject_link_id IN(SELECT id FROM campaign_subject_links WHERE workspace_id=$1 AND contact_id=$2)',
    ['request_fingerprint'], { request_fingerprint: 'NULL' }),
  campaignPrivacyEntry('campaign_conversion_outbox', ['id','workspace_id','site_id','outcome_kind','external_outcome_id','payload','payload_hash','state','attempts','available_at','lease_token','lease_expires_at','last_error','created_at','updated_at'],
    `t.payload->>'contactId'=$2::text`, ['payload_hash','lease_token'], { payload_hash: 'NULL', lease_token: 'NULL' }),
  campaignPrivacyEntry('campaign_email_dispatches', ['id','workspace_id','campaign_id','placement_id','approved_revision','sender_ref','reply_to','purpose_key','segment_id','segment_version','audience_snapshot','content_snapshot','tracking_options','authority_snapshot','request_fingerprint','state','scheduled_at','approved_by','approved_at','state_changed_at','started_at','completed_at','created_at','updated_at'], null,
    ['request_fingerprint','authority_snapshot']),
  campaignPrivacyEntry('campaign_email_recipients', ['id','workspace_id','dispatch_id','contact_id','email_address','address_hash','personalization_snapshot','eligibility_snapshot','delivery_id','state','exclusion_reason','admitted_at','completed_at','created_at','updated_at'], 't.contact_id=$2', ['address_hash'], { address_hash: 'NULL' }),
  campaignPrivacyEntry('campaign_email_jobs', ['id','workspace_id','dispatch_id','recipient_id','state','attempts','available_at','lease_token','lease_expires_at','last_error','created_at','updated_at'],
    'EXISTS(SELECT 1 FROM campaign_email_recipients r WHERE r.workspace_id=$1 AND r.id=t.recipient_id AND r.contact_id=$2)', ['lease_token'], { lease_token: 'NULL' }),
  campaignPrivacyEntry('campaign_unsubscribe_tokens', ['id','workspace_id','recipient_id','purpose_key','token_hash','all_marketing','expires_at','used_at','revoked_at','created_at'],
    'EXISTS(SELECT 1 FROM campaign_email_recipients r WHERE r.workspace_id=$1 AND r.id=t.recipient_id AND r.contact_id=$2)', ['token_hash'], { token_hash: 'NULL' }),
  campaignPrivacyEntry('campaign_email_link_tokens', ['id','workspace_id','recipient_id','link_id','token_hash','expires_at','revoked_at','created_at'],
    'EXISTS(SELECT 1 FROM campaign_email_recipients r WHERE r.workspace_id=$1 AND r.id=t.recipient_id AND r.contact_id=$2)', ['token_hash'], { token_hash: 'NULL' }),
  campaignPrivacyEntry('campaign_daily_metrics', ['id','workspace_id','metric_date','campaign_id','placement_id','link_id','site_id','conversion_kind','attribution_model','is_test','raw_redirect_requests','filtered_redirect_requests','page_views','sessions','visitors','verified_conversions','leads','deals','email_accepted','updated_at'], null),
  campaignPrivacyEntry('campaign_command_receipts', ['workspace_id','idempotency_key','request_fingerprint','actor_kind','actor_reference','result','created_at'],
    `t.result->>'contactId'=$2::text`, ['idempotency_key','request_fingerprint'], { idempotency_key: 'NULL', request_fingerprint: 'NULL' }, 't.idempotency_key'),
]

/** Commercial records attach to companies and deals, never to a person subject. */
const commercialPrivacyEntry = (
  domain: string,
  columns: readonly string[],
  excludedColumns: readonly string[] = [],
  orderBy = 't.id',
): CrmPrivacyCoverageEntry => ({
  domain, columns, excludedColumns, workspaceWhere: 'true', subjectWhere: null,
  subjectRedactions: {}, transforms: {}, orderBy,
  reason: 'Commercial references and their configuration attach to company and deal records, not to a person subject; they are exported with the workspace.',
})

const COMMERCIAL_PRIVACY_COVERAGE: readonly CrmPrivacyCoverageEntry[] = [
  commercialPrivacyEntry('crm_reference_definitions', ['id','workspace_id','definition_key','label','target_kinds','assignment_mode','namespace_key','format','partition_dimensions','categories','timezone','assignment_event','change_policy','status','version','created_by_kind','created_by_id','created_by_user_id','updated_by_kind','updated_by_id','updated_by_user_id','created_at','updated_at']),
  commercialPrivacyEntry('crm_number_series', ['id','workspace_id','definition_id','counter_start','counter_width','partition_dimensions','config_version','state','version','created_at','updated_at']),
  commercialPrivacyEntry('crm_number_partitions', ['workspace_id','series_id','partition_key','next_value','allocated_count','created_at','updated_at'], [], 't.series_id,t.partition_key'),
  commercialPrivacyEntry('crm_business_references', ['id','workspace_id','definition_id','definition_version','target_kind','target_id','printable_value','normalized_value','origin','status','format_snapshot','series_id','partition_key','counter_value','parent_reference_id','parent_snapshot','business_date','category_key','external_evidence','operation_id','assigned_by_kind','assigned_by_id','assigned_by_user_id','status_reason','version','created_at','updated_at']),
  commercialPrivacyEntry('crm_business_reference_history', ['id','workspace_id','reference_id','definition_id','target_kind','target_id','action','former_value','new_value','reason','actor_kind','actor_id','actor_user_id','operation_id','effective_at']),
  commercialPrivacyEntry('crm_seller_profiles', ['id','workspace_id','seller_key','legal_name','display_name','company_id','timezone','status','user_id','assistant_id','sensitivity','compartments','project_ids','version','created_by_kind','created_by_id','created_by_user_id','updated_by_kind','updated_by_id','updated_by_user_id','created_at','updated_at']),
  { ...commercialPrivacyEntry('crm_customer_accounts', ['id','workspace_id','seller_id','company_id','label','billing_contact_id','billing_address','status','user_id','assistant_id','sensitivity','compartments','project_ids','version','created_by_kind','created_by_id','created_by_user_id','updated_by_kind','updated_by_id','updated_by_user_id','created_at','updated_at']),
    subjectWhere: 't.billing_contact_id=$2',
    reason: 'Customer accounts attach to companies; an account naming the person as its billing contact is part of that person\'s export.' },
  commercialPrivacyEntry('crm_commercial_profile_versions', ['id','workspace_id','owner_kind','seller_id','account_id','agreement_key','owner_key','deal_ids','version','status','fields','effective_from','effective_to','evidence','user_id','assistant_id','sensitivity','compartments','project_ids','operation_id','accepted_by_kind','accepted_by_id','accepted_by_user_id','created_at','superseded_at']),
  commercialPrivacyEntry('crm_operation_definitions', ['id','workspace_id','operation_key','operation_kind','label','current_version_id','status','version','created_by_kind','created_by_id','created_by_user_id','updated_by_kind','updated_by_id','updated_by_user_id','created_at','updated_at']),
  commercialPrivacyEntry('crm_operation_versions', ['id','workspace_id','definition_id','version_number','state','instructions','instruction_source','field_bindings','template_binding','review_policy','reference_definition_key','config_hash','operation_id','proposed_by_kind','proposed_by_id','proposed_by_user_id','accepted_by_kind','accepted_by_id','accepted_by_user_id','accepted_at','created_at']),
  commercialPrivacyEntry('crm_commercial_preparations', ['id','workspace_id','operation_definition_id','operation_version_id','operation_kind','account_id','seller_id','title','state','version','ready_version','ready_by_kind','ready_by_id','ready_by_user_id','ready_at','office_artifact_id','office_version','office_binding','draft_render_error','user_id','assistant_id','sensitivity','compartments','project_ids','created_by_kind','created_by_id','created_by_user_id','updated_by_kind','updated_by_id','updated_by_user_id','created_at','updated_at']),
  commercialPrivacyEntry('crm_preparation_versions', ['id','workspace_id','preparation_id','version','content','resolution','totals','questions','draft_ready','issue_ready','source_hash','content_hash','operation_id','actor_kind','actor_id','actor_user_id','created_at']),
  commercialPrivacyEntry('crm_invoices', ['id','workspace_id','origin','preparation_id','seller_id','account_id','state','number','reference_id','issue_date','currency','minor_units','subtotal','tax_rate','tax_amount','total','frozen_payload','frozen_hash','external_provider','external_remote_id','office_artifact_id','office_version','xlsx_release_id','xlsx_file_id','xlsx_sha256','pdf_release_id','pdf_file_id','pdf_sha256','pdf_page_count','issued_at','voided_at','void_reason','user_id','assistant_id','sensitivity','compartments','project_ids','version','created_at','updated_at']),
  commercialPrivacyEntry('crm_invoice_lines', ['id','workspace_id','invoice_id','position','description','quantity','unit_price','amount','deal_id','created_at']),
  commercialPrivacyEntry('crm_invoice_allocations', ['id','workspace_id','invoice_id','deal_id','amount','currency','created_at','billing_request_id']),
  commercialPrivacyEntry('crm_governance_policies', ['workspace_id','subject','policy','version','updated_by_kind','updated_by_id','updated_by_user_id','updated_at'], [], 't.subject'),
  commercialPrivacyEntry('crm_engagement_catalogs', ['workspace_id','catalog','entries','version','updated_by_kind','updated_by_id','updated_by_user_id','updated_at'], [], 't.catalog'),
  commercialPrivacyEntry('crm_change_requests', ['id','workspace_id','target_kind','target_id','applied_target_id','policy_subject','state','revision','draft_changes','note','user_id','assistant_id','sensitivity','compartments','project_ids','author_kind','author_id','author_user_id','version','created_at','updated_at']),
  commercialPrivacyEntry('crm_change_request_revisions', ['id','workspace_id','request_id','revision','changes','current_snapshot','base_versions','policy','policy_version','payload_hash','actor_kind','actor_id','actor_user_id','created_at']),
  commercialPrivacyEntry('crm_change_request_decisions', ['id','workspace_id','request_id','revision','decision','reason','actor_kind','actor_id','actor_user_id','created_at']),
  commercialPrivacyEntry('crm_engagement_extensions', ['workspace_id','deal_id','service_category','period_start','period_end','financial_period','work_status','deadline','owner_user_id','participant_ids','recurrence_parent_deal_id','recurrence_period_key','version','created_at','updated_at'], [], 't.deal_id'),
  commercialPrivacyEntry('crm_commercial_values', ['id','workspace_id','deal_id','value_kind','version','status','amount','currency','rate','evidence','operation_id','actor_kind','actor_id','actor_user_id','user_id','assistant_id','sensitivity','compartments','project_ids','created_at']),
  commercialPrivacyEntry('crm_billing_requests', ['id','workspace_id','deal_id','state','amount','currency','description','reviewed_values','review_step','reviewed_by_user_id','reviewed_at','finance_by_user_id','finance_at','invoice_id','return_reason','author_kind','author_id','author_user_id','user_id','assistant_id','sensitivity','compartments','project_ids','version','created_at','updated_at']),
  commercialPrivacyEntry('crm_provider_bindings', ['id','workspace_id','binding_key','label','integration_credential_id','writer_state','record_classes','reference_definitions','version','created_by_kind','created_by_id','created_by_user_id','created_at','updated_at']),
  commercialPrivacyEntry('crm_legacy_id_mappings', ['id','workspace_id','binding_id','legacy_type','legacy_id','target_kind','target_id','status','import_id','created_by_kind','created_by_id','created_by_user_id','created_at','updated_at']),
  commercialPrivacyEntry('crm_erp_imports', ['id','workspace_id','binding_id','state','records','records_hash','report','report_hash','outcome','version','staged_by_kind','staged_by_id','staged_by_user_id','confirmed_by_kind','confirmed_by_id','confirmed_by_user_id','created_at','confirmed_at']),
  commercialPrivacyEntry('crm_projection_events', ['seq','workspace_id','subject_kind','subject_id','version','tombstone','created_at'], [], 't.seq'),
  commercialPrivacyEntry('crm_projection_receipts', ['id','workspace_id','binding_id','event_seq','subject_id','version','outcome','created_at']),
  commercialPrivacyEntry('crm_cutover_runs', ['id','workspace_id','binding_id','state','record_classes','source','reconciliation','final_delta','last_import_id','version','prepared_by_kind','prepared_by_id','prepared_by_user_id','committed_by_kind','committed_by_id','committed_by_user_id','created_at','committed_at']),
  commercialPrivacyEntry('crm_issue_attempts', ['id','workspace_id','invoice_id','attempt','state','operation_id','render_user_id','lease_token','lease_expires_at','error_code','error_detail','office_version','created_at','started_at','finished_at'], ['lease_token']),
  commercialPrivacyEntry('crm_operation_receipts', ['workspace_id','operation_id','command_kind','request_fingerprint','actor_kind','actor_id','result','created_at'], ['request_fingerprint'], 't.operation_id'),
]

/** Client delivery oversight (migration 767): evidence shells attached to companies, deals and members. */
const deliveryOversightPrivacyEntry = (
  domain: string,
  columns: readonly string[],
  excludedColumns: readonly string[],
  orderBy = 't.id',
): CrmPrivacyCoverageEntry => ({
  domain, columns, excludedColumns, workspaceWhere: 'true', subjectWhere: null,
  subjectRedactions: {}, transforms: {}, orderBy,
  reason: 'Delivery evidence shells keep native ids, links, states and actors. Quotes, outcomes and statements repeat native Chat, Episode, File or governed-term content and stay with that source; the saved audience floor and replay hash are internal. The projection attaches to companies, deals and members, never to a person subject.',
})

const DELIVERY_SCOPE_FLOOR = ['user_id','assistant_id','sensitivity','compartments','project_ids'] as const
const DELIVERY_OVERSIGHT_PRIVACY_COVERAGE: readonly CrmPrivacyCoverageEntry[] = [
  deliveryOversightPrivacyEntry('crm_delivery_commitments', ['id','workspace_id','candidate_key','source_kind','source_id','source_revision','source_selector','outcome','due_date','company_id','deal_id','task_ids','goal_ids','agreeing_user_id','recognition_state','recognition_reason','origin_chat_id',...DELIVERY_SCOPE_FLOOR,'request_hash','version','created_at','updated_at'],
    ['source_selector','outcome',...DELIVERY_SCOPE_FLOOR,'request_hash']),
  deliveryOversightPrivacyEntry('crm_delivery_observations', ['id','workspace_id','commitment_id','source_kind','source_id','source_revision','source_selector','kind','claim','statement','work_id','reporter_user_id','occurred_at','read_at','withdrawn_at',...DELIVERY_SCOPE_FLOOR,'created_at'],
    ['source_selector','statement',...DELIVERY_SCOPE_FLOOR]),
  deliveryOversightPrivacyEntry('crm_delivery_history', ['id','workspace_id','commitment_id','version','operation_id','action','actor_kind','actor_id','reason','source_revision','created_at'], ['reason']),
]

function excludedWebsiteContent(domain: string, columns: string[], orderBy: string): CrmPrivacyCoverageEntry {
  return {
    domain, columns, excludedColumns: [...columns], workspaceWhere: 'false', subjectWhere: null,
    subjectRedactions: {}, transforms: {}, orderBy,
    reason: 'Website draft and publication documents have no canonical CRM subject attribution; use the separate website content facility.',
  }
}

function workspaceOnlyConfiguration(orderBy: string) {
  return {
    orderBy, subjectWhere: null, workspaceWhere: 'true', subjectRedactions: {}, transforms: {},
    reason: 'Workspace configuration is outside a single-person slice.',
  }
}

function subjectAttributedRows(subjectWhere: string) {
  return {
    orderBy: 't.id', subjectWhere, workspaceWhere: 'true', subjectRedactions: {}, transforms: {},
    reason: 'Rows follow explicit CRM attribution.',
  }
}

const subjectEmails = "SELECT lower(btrim(COALESCE(NULLIF(e.attributes->>'email',''),e.canonical_id))) FROM entities e"
  + " WHERE e.workspace_id=$1 AND e.id=$2 AND COALESCE(NULLIF(e.attributes->>'email',''),e.canonical_id) IS NOT NULL"
  + " UNION SELECT lower(btrim(i.normalized_value)) FROM entity_external_identities i"
  + " WHERE i.workspace_id=$1 AND i.entity_id=$2 AND i.identity_kind='email'"
const otherPersonEmails = "SELECT lower(btrim(COALESCE(NULLIF(e.attributes->>'email',''),e.canonical_id))) FROM entities e"
  + " WHERE e.workspace_id=$1 AND e.id<>$2 AND e.kind='person' AND COALESCE(NULLIF(e.attributes->>'email',''),e.canonical_id) IS NOT NULL"
  + " UNION SELECT lower(btrim(i.normalized_value)) FROM entity_external_identities i JOIN entities e ON e.workspace_id=i.workspace_id AND e.id=i.entity_id"
  + " WHERE i.workspace_id=$1 AND i.entity_id<>$2 AND e.kind='person' AND i.identity_kind='email'"
const draftRecipients = 'unnest(t.to_addresses||t.cc_addresses||t.bcc_addresses) a'
const hasSubjectRecipient = `EXISTS(SELECT 1 FROM ${draftRecipients} WHERE lower(btrim(a)) IN(${subjectEmails}))`
const hasOtherPersonRecipient = `EXISTS(SELECT 1 FROM ${draftRecipients} WHERE lower(btrim(a)) IN(${otherPersonEmails}))`
const hasUnmatchedRecipient = `EXISTS(SELECT 1 FROM ${draftRecipients} WHERE a IS NULL OR lower(btrim(a)) NOT IN(${subjectEmails}))`

function draftSubjectRedactions() {
  const addresses = (column: string) => `ARRAY(SELECT a FROM unnest(t.${column}) a WHERE lower(btrim(a)) IN(${subjectEmails}))`
  const privateContent = (value: string, shared: string) => `CASE WHEN ${hasOtherPersonRecipient} THEN ${shared}`
    + ` ELSE (CASE WHEN NOT ${hasSubjectRecipient} THEN NULL`
    + ` ELSE (CASE WHEN ${hasUnmatchedRecipient} THEN ${shared} ELSE ${value} END) END) END`
  return {
    from_address: `CASE WHEN NOT ${hasSubjectRecipient} THEN NULL ELSE (NULL) END`,
    to_addresses: addresses('to_addresses'),
    cc_addresses: addresses('cc_addresses'),
    bcc_addresses: addresses('bcc_addresses'),
    subject: privateContent('t.subject', 'NULL'),
    body: privateContent('t.body', 'NULL'),
    attachment_refs: privateContent('to_jsonb(t.attachment_refs)', "'[]'::jsonb"),
  }
}

function deliveryReceiptSubjectRedactions() {
  const recipients = "COALESCE(t.envelope->'to','[]'::jsonb)||COALESCE(t.envelope->'cc','[]'::jsonb)||COALESCE(t.envelope->'bcc','[]'::jsonb)"
  const shared = 'EXISTS(SELECT 1 FROM crm_delivery_receipt_contacts c WHERE c.workspace_id=$1 AND c.delivery_id=t.delivery_id AND c.contact_id<>$2)'
    + ` OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(${recipients}) a WHERE a IS NULL OR lower(btrim(a)) NOT IN(${subjectEmails}))`
  const privateValue = (value: string) => `CASE WHEN ${shared} THEN NULL ELSE ${value} END`
  const addresses = (field: string) => `COALESCE((SELECT jsonb_agg(a) FROM jsonb_array_elements_text(COALESCE(t.envelope->'${field}','[]'::jsonb)) a WHERE lower(btrim(a)) IN(${subjectEmails})),'[]'::jsonb)`
  const fields = [
    ...['kind', 'deliveryId', 'connectorInstanceId', 'purposeKey', 'templateKey'].map(key => `'${key}',t.envelope->'${key}'`),
    ...['subject', 'body', 'attachments'].map(key => `'${key}',${privateValue(`t.envelope->'${key}'`)}`),
    ...['to', 'cc', 'bcc'].map(key => `'${key}',${addresses(key)}`),
  ]
  return {
    envelope: `CASE WHEN t.envelope IS NULL THEN NULL ELSE jsonb_build_object(${fields.join(',')}) END`,
    provider_receipt: privateValue('t.provider_receipt'),
  }
}

const taskReferencesOtherPerson = [
  "EXISTS(SELECT 1 FROM association_enquiries q WHERE q.workspace_id=$1 AND (q.follow_up_task_id=t.id AND q.contact_id<>$2))",
  "(t.attributes->>'crm_contact_id' IS NOT NULL AND t.attributes->>'crm_contact_id'<>$2::text)",
  "EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND (e.kind='person' AND e.id<>$2 AND EXISTS(SELECT 1 FROM entity_links l WHERE l.workspace_id=$1 AND ((l.source_kind='task' AND l.source_id::text=t.id::text AND l.target_kind IN('entity','contact','company','deal') AND l.target_id::text=e.id::text) OR (l.target_kind='task' AND l.target_id::text=t.id::text AND l.source_kind IN('entity','contact','company','deal') AND l.source_id::text=e.id::text)))))",
  "EXISTS(SELECT 1 FROM association_enquiries q WHERE q.workspace_id=$1 AND q.id::text=t.attributes->>'crm_submission_id' AND q.contact_id<>$2)",
].join(' OR ')

function privateTaskColumn(column: string) {
  return 'CASE WHEN EXISTS(SELECT 1 FROM pg_temp.crm_privacy_copy_tasks s WHERE s.id=t.id AND s.shared) THEN NULL'
    + ` ELSE (CASE WHEN ${taskReferencesOtherPerson} THEN NULL ELSE t.${column} END) END`
}

export const CRM_PRIVACY_COVERAGE: readonly CrmPrivacyCoverageEntry[] = [
  ...COMMERCIAL_PRIVACY_COVERAGE,
  ...DELIVERY_OVERSIGHT_PRIVACY_COVERAGE,
  excludedWebsiteContent('association_membership_catalogues', ['workspace_id', 'draft_version', 'draft', 'published_revision', 'observations', 'updated_at'], 't.workspace_id'),
  excludedWebsiteContent('association_membership_catalogue_revisions', ['workspace_id', 'revision', 'document', 'actor', 'published_at'], 't.workspace_id,t.revision'),
  excludedWebsiteContent('association_programme_catalogues', ['workspace_id', 'draft_version', 'draft', 'published_revision', 'observations', 'updated_at'], 't.workspace_id'),
  excludedWebsiteContent('association_programme_catalogue_revisions', ['workspace_id', 'revision', 'document', 'actor', 'published_at'], 't.workspace_id,t.revision'),
  excludedWebsiteContent('association_site_content', ['workspace_id', 'collection', 'draft_version', 'draft', 'published_revision', 'observations', 'updated_at'], 't.workspace_id,t.collection'),
  excludedWebsiteContent('association_site_content_revisions', ['workspace_id', 'collection', 'revision', 'document', 'actor', 'published_at'], 't.workspace_id,t.collection,t.revision'),
  ...CAMPAIGN_PRIVACY_COVERAGE,
  {
    domain:'goal_crm_event_sources',columns:['workspace_id','goal_id','event_id','event_binding','created_at'],
    excludedColumns:['workspace_id','goal_id','event_id','event_binding','created_at'],workspaceWhere:'false',
    subjectWhere:null,subjectRedactions:{},transforms:{},orderBy:'t.goal_id,t.event_id',
    reason:'Internal causal permission receipts contain no exportable CRM content. Their event references remain to prevent permission loss through deletion.',
  },
  {
    domain:'crm_erasure_journal_targets',columns:['table_name','key_columns','capture_inserts'],
    excludedColumns:['table_name','key_columns','capture_inserts'],workspaceWhere:'false',workspacePredicate:'false',
    subjectWhere:null,subjectRedactions:{},transforms:{},orderBy:'t.table_name',
    reason:'Database schema registry has no workspace content and is excluded.',
  },
  {
    domain:'crm_erasure_journal',
    columns:['sequence','id','workspace_id','table_name','operation','row_key','effect','captured_at'],
    excludedColumns:['sequence','row_key','effect'],workspaceWhere:'true',subjectWhere:null,
    subjectRedactions:{},transforms:{},orderBy:'t.id',
    reason:'Protected recovery evidence has separate custody. Only existence metadata is included; keys and mutation values are excluded.',
  },
  {
    domain: 'association_integration_events',
    columns: ['id','workspace_id','provider','provider_event_id','provider_reference','occurred_at','target_kind','order_id','entitlement_id','contact_id','plan_id',
      'request_fingerprint','normalized_payload','admitted_actor','execution_actor','state','attempts','cycle_attempts','lease_token','lease_expires_at','next_attempt_at','last_error_code','created_at','updated_at','applied_at','scope_snapshot','scope_sources'],
    excludedColumns: ['scope_snapshot','scope_sources','admitted_actor','execution_actor','lease_token'], workspaceWhere: 'true',
    subjectWhere: 't.contact_id=$2 OR EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND r.order_id=t.order_id AND r.attendee_contact_id=$2)',
    subjectRedactions: { request_fingerprint: 'NULL', normalized_payload: 'NULL', provider_reference: 'NULL', provider_event_id: 'NULL', contact_id: 'CASE WHEN t.contact_id=$2 THEN t.contact_id ELSE NULL END' },
    transforms: {}, orderBy: 't.id', reason: 'Durable normalized status and target attribution remain; execution authority and shared provider payloads are excluded or redacted.',
  },
  {
    domain: 'association_waitlist_offers',
    columns: ['id','workspace_id','submission_id','ticket_id','promotion_id','order_id','request_fingerprint','actor_kind','actor_credential_id','created_at'],
    excludedColumns: [], workspaceWhere: 'true',
    subjectWhere: 'EXISTS(SELECT 1 FROM association_enquiries q WHERE q.workspace_id=$1 AND q.id=t.submission_id AND q.contact_id=$2) OR EXISTS(SELECT 1 FROM association_orders o WHERE o.workspace_id=$1 AND o.id=t.order_id AND o.contact_id=$2)',
    subjectRedactions: { request_fingerprint: 'NULL', actor_credential_id: 'NULL' }, transforms: {}, orderBy: 't.id',
    reason: 'One canonical contact links the waitlist submission to its order; promotion identity contains no copied form payload.',
  },
  {
    domain: 'association_inventory_boundaries',
    columns: ['id','workspace_id','event_id','ticket_id','sold_out','revision','capacity','used','created_at','updated_at'],
    excludedColumns: [], workspaceWhere: 'true', subjectWhere: null,
    subjectRedactions: {}, transforms: {}, orderBy: 't.id',
    reason: 'Committed capacity counts and workflow revisions contain no participant identity.',
  },
  {
    domain: 'association_promotions',
    columns: ['id','workspace_id','promotion_key','name','code_digest','discount_type','percentage_basis_points',
      'amount_minor','currency','buy_quantity','get_quantity','target_kind','target_ids','recurrence_mode','recurrence_cycles','apply_mode',
      'valid_from','valid_to','max_uses','max_uses_per_contact',
      'combines_with_member_price','release_on_full_refund','status','created_at','updated_at',
      'source_system','source_site','source_promotion_id','source_redeemed_uses','source_import','scope_snapshot','scope_sources','scope_sources_minimized'],
    excludedColumns: ['code_digest','source_import','scope_snapshot','scope_sources','scope_sources_minimized'], workspaceWhere: 'true', subjectWhere: null,
    subjectRedactions: {}, transforms: {}, orderBy: 't.id',
    reason: 'Promotion rules are workspace configuration; the redeemable code digest is excluded from exports.',
  },
  {
    domain: 'association_membership_checkouts',
    columns: ['id','workspace_id','contact_id','plan_id','idempotency_key','request_fingerprint','status','currency',
      'subtotal_minor','discount_minor','total_minor','promotion_id','promotion_snapshot','reservation_expires_at',
      'provider','provider_reference','provider_coupon_reference','created_at','updated_at','scope_snapshot','scope_sources'],
    excludedColumns: ['idempotency_key','request_fingerprint','scope_snapshot','scope_sources'], workspaceWhere: 'true', subjectWhere: 't.contact_id=$2',
    subjectRedactions: { idempotency_key: 'NULL', request_fingerprint: 'NULL' }, transforms: {}, orderBy: 't.id',
    reason: 'The subject receives their checkout and discount evidence without private replay identifiers.',
  },
  {
    domain: 'association_promotion_source_contact_uses',
    columns: ['id','workspace_id','promotion_id','contact_id','uses','created_at'],
    excludedColumns: [], workspaceWhere: 'true', subjectWhere: 't.contact_id=$2',
    subjectRedactions: {}, transforms: {}, orderBy: 't.id',
    reason: 'Historical per-contact usage is personal linkage used only to preserve an imported cap.',
  },
  {
    domain: 'association_promotion_uses',
    columns: ['id','workspace_id','promotion_id','order_id','membership_checkout_id','contact_id','state','reservation_expires_at',
      'released_reason','created_at','updated_at'],
    excludedColumns: [], workspaceWhere: 'true',
    subjectWhere: 't.contact_id=$2 OR EXISTS(SELECT 1 FROM association_membership_checkouts c WHERE c.workspace_id=$1 AND c.id=t.membership_checkout_id AND c.contact_id=$2) OR EXISTS(SELECT 1 FROM association_orders o WHERE o.workspace_id=$1 AND o.id=t.order_id AND (o.contact_id=$2 OR EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND r.order_id=o.id AND r.attendee_contact_id=$2)))',
    subjectRedactions: { contact_id: 'CASE WHEN t.contact_id=$2 THEN t.contact_id ELSE NULL END' },
    transforms: {}, orderBy: 't.id',
    reason: 'Promotion accounting remains with the retained order; another buyer identity is redacted.',
  },
  {
    "domain": "association_audit_log",
    "columns": [
      "id",
      "workspace_id",
      "action",
      "subject_kind",
      "subject_id",
      "actor_kind",
      "actor_credential_id",
      "acting_user_id",
      "metadata",
      "created_at",
      "scope_subject_kind", "scope_sources", "scope_origin", "scope_held", "scope_erased"
    ],
    "excludedColumns": ["scope_subject_kind", "scope_sources", "scope_origin", "scope_held", "scope_erased"],
    "orderBy": "t.id",
    "subjectWhere": "(((t.subject_kind IN('person','contact','entity') AND t.subject_id::text=$2::text) OR (t.subject_kind IN('submission','enquiry') AND EXISTS(SELECT 1 FROM association_enquiries q WHERE q.workspace_id=$1 AND (q.id::text=t.subject_id::text AND q.contact_id=$2))) OR (t.subject_kind IN('membership','entitlement') AND EXISTS(SELECT 1 FROM association_memberships m WHERE m.workspace_id=$1 AND (m.id::text=t.subject_id::text AND m.contact_id=$2))) OR (t.subject_kind IN('participation','registration') AND EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND (r.id::text=t.subject_id::text AND r.attendee_contact_id=$2))) OR (t.subject_kind='order' AND EXISTS(SELECT 1 FROM association_orders o WHERE o.workspace_id=$1 AND (o.id::text=t.subject_id::text AND (o.contact_id=$2 OR EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND (r.order_id=o.id AND r.attendee_contact_id=$2))))))) OR t.metadata->>'contactId'=$2::text) OR (t.subject_kind='task' AND t.subject_id IN(SELECT id FROM pg_temp.crm_privacy_copy_tasks))",
    "workspaceWhere": "true",
    "subjectRedactions": {
      "metadata": "'{}'::jsonb",
      "subject_id": "CASE WHEN EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND e.kind='person' AND e.id<>$2 AND e.id::text=t.subject_id::text) THEN NULL ELSE t.subject_id END"
    },
    "transforms": {},
    "reason": "Audit attribution remains without multi-party metadata."
  },
  {
    "domain": "association_consent_events",
    "columns": [
      "id",
      "workspace_id",
      "contact_id",
      "purpose",
      "action",
      "wording_version",
      "source",
      "occurred_at",
      "provider",
      "provider_event_id",
      "metadata",
      "created_at",
      "purpose_id",
      "wording_hash",
      "wording_snapshot",
      "actor_kind",
      "actor_credential_id",
      "acting_user_id",
      "request_fingerprint",
      "wording_version_id",
      "wording_locale"
      ,"scope_snapshot", "scope_sources"
    ],
    "excludedColumns": ["scope_snapshot", "scope_sources"],
    ...subjectAttributedRows("t.contact_id=$2"),
  },
  {
    "domain": "association_enquiries",
    "columns": [
      "id",
      "workspace_id",
      "contact_id",
      "source",
      "source_site",
      "source_form",
      "source_submission_id",
      "request_fingerprint",
      "subject",
      "message",
      "submitted_data",
      "status",
      "queue_key",
      "owner_user_id",
      "submitted_at",
      "created_at",
      "updated_at",
      "definition_id",
      "definition_version_id",
      "follow_up_task_id",
      "definition_schema_hash",
      "definition_schema_snapshot",
      "identity_verification_evidence",
      "historical_import", "scope_snapshot", "scope_sources"
    ],
    "excludedColumns": ["scope_snapshot", "scope_sources"],
    ...subjectAttributedRows("t.contact_id=$2"),
  },
  {
    "domain": "association_enquiry_notes",
    "columns": [
      "id",
      "workspace_id",
      "enquiry_id",
      "body",
      "actor_kind",
      "actor_credential_id",
      "acting_user_id",
      "created_at"
    ],
    "excludedColumns": [],
    ...subjectAttributedRows("EXISTS(SELECT 1 FROM association_enquiries q WHERE q.workspace_id=$1 AND (q.id::text=t.enquiry_id::text AND q.contact_id=$2))"),
  },
  {
    domain: 'association_submission_attachments',
    columns: ['id','workspace_id','submission_id','attachment_key','original_name','mime_type','content_bytes','size_bytes','sha256','created_at'],
    excludedColumns: ['content_bytes'],
    orderBy: 't.id',
    subjectWhere: 'EXISTS(SELECT 1 FROM association_enquiries q WHERE q.workspace_id=$1 AND q.id=t.submission_id AND q.contact_id=$2)',
    workspaceWhere: 'true',
    subjectRedactions: {},
    transforms: {},
    reason: 'Submission attachment metadata and digest are exportable; normalized binary content stays behind authenticated download and is excluded from bulk privacy export.',
  },
  {
    "domain": "association_events",
    "columns": [
      "id",
      "workspace_id",
      "slug",
      "programme_key",
      "title",
      "description",
      "starts_at",
      "ends_at",
      "timezone",
      "mode",
      "venue",
      "online_url",
      "registration_opens_at",
      "registration_closes_at",
      "capacity",
      "status",
      "canonical_url",
      "metadata",
      "created_at",
      "updated_at"
    ],
    "excludedColumns": [],
    ...subjectAttributedRows("EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND (r.event_id=t.id AND (r.attendee_contact_id=$2 OR EXISTS(SELECT 1 FROM association_orders o WHERE o.workspace_id=$1 AND (o.id::text=r.order_id::text AND (o.contact_id=$2 OR EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND (r.order_id=o.id AND r.attendee_contact_id=$2))))))))"),
  },
  {
    "domain": "association_external_identities",
    "columns": [
      "id",
      "workspace_id",
      "contact_id",
      "provider",
      "provider_subject",
      "created_at",
      "updated_at"
    ],
    "excludedColumns": [],
    ...subjectAttributedRows("t.contact_id=$2"),
  },
  {
    "domain": "association_membership_plans",
    "columns": [
      "id",
      "workspace_id",
      "plan_key",
      "name",
      "currency",
      "fee_minor",
      "billing_period",
      "benefits",
      "eligibility_note",
      "active_from",
      "active_to",
      "published",
      "provider",
      "provider_plan_id",
      "created_at",
      "updated_at"
    ],
    "excludedColumns": [],
    ...subjectAttributedRows("EXISTS(SELECT 1 FROM association_memberships m WHERE m.workspace_id=$1 AND (m.contact_id=$2 AND m.plan_id=t.id)) OR EXISTS(SELECT 1 FROM association_membership_offline_rescues r WHERE r.workspace_id=$1 AND r.contact_id=$2 AND r.plan_id=t.id) OR EXISTS(SELECT 1 FROM association_sponsorship_allocations a WHERE a.workspace_id=$1 AND a.beneficiary_plan_id=t.id AND (a.sponsor_contact_id=$2 OR EXISTS(SELECT 1 FROM association_sponsorship_invitations i WHERE i.workspace_id=$1 AND i.allocation_id=a.id AND (i.nominee_contact_id=$2 OR i.redeemed_contact_id=$2))))"),
  },
  {
    "domain": "association_memberships",
    "columns": [
      "id",
      "workspace_id",
      "contact_id",
      "plan_id",
      "idempotency_key",
      "request_fingerprint",
      "status",
      "starts_at",
      "ends_at",
      "renewal_mode",
      "provider",
      "provider_membership_id",
      "provider_period_id",
      "predecessor_id",
      "sponsorship_allocation_id",
      "membership_checkout_id",
      "created_at",
      "updated_at", "scope_snapshot","scope_sources"],
    "excludedColumns": [ "scope_snapshot","scope_sources"],
    "orderBy": "t.id",
    "subjectWhere": "t.contact_id=$2",
    "workspaceWhere": "true",
    "subjectRedactions": { "provider_period_id": "NULL" },
    "transforms": {},
    "reason": "Rows follow explicit CRM attribution."
  },
  {
    domain: 'association_membership_source_imports',
    columns: [
      'id','workspace_id','membership_id','source_system','source_site','source_membership_id',
      'source_plan_id','source_member_id','source_order_id','source_subscription_id',
      'source_payment_provider','source_payment_reference','source_status','source_renewal_status',
      'source_payment_status','source_refund_status','purchased_at','cancelled_at','relationships',
      'metadata','import_job_id','import_row','request_fingerprint','created_at',
    ],
    excludedColumns: ['import_job_id','import_row','request_fingerprint'],
    orderBy: 't.id',
    subjectWhere: 'EXISTS(SELECT 1 FROM association_memberships m WHERE m.workspace_id=$1 AND m.id=t.membership_id AND m.contact_id=$2)',
    workspaceWhere: 'true',
    subjectRedactions: {},
    transforms: {},
    reason: 'The source subscription and paid-through lineage follows its imported membership; private importer replay coordinates are excluded.',
  },
  {
    "domain": "association_sponsorship_allocations",
    "columns": [
      "id","workspace_id","sponsor_contact_id","sponsor_membership_id","beneficiary_plan_id",
      "idempotency_key","request_fingerprint","seat_limit","starts_at","ends_at","invitation_ttl_hours",
      "status","cancellation_reason","cancelled_at","created_at","updated_at", "scope_snapshot","scope_sources"],
    "excludedColumns": ["idempotency_key","request_fingerprint", "scope_snapshot","scope_sources"],
    "orderBy": "t.id",
    "subjectWhere": "t.sponsor_contact_id=$2 OR EXISTS(SELECT 1 FROM association_sponsorship_invitations i WHERE i.workspace_id=$1 AND i.allocation_id=t.id AND (i.nominee_contact_id=$2 OR i.redeemed_contact_id=$2))",
    "workspaceWhere": "true",
    "subjectRedactions": {
      "sponsor_contact_id": "CASE WHEN t.sponsor_contact_id=$2 THEN t.sponsor_contact_id ELSE NULL END",
      "sponsor_membership_id": "CASE WHEN t.sponsor_contact_id=$2 THEN t.sponsor_membership_id ELSE NULL END",
      "cancellation_reason": "CASE WHEN t.sponsor_contact_id=$2 THEN t.cancellation_reason ELSE NULL END"
    },
    "transforms": {},
    "reason": "Allocation policy and the subject's participation are included; another person's sponsor identity and internal replay evidence are redacted."
  },
  {
    "domain": "association_sponsorship_invitations",
    "columns": [
      "id","workspace_id","allocation_id","nominee_contact_id","token_hash","idempotency_key","request_fingerprint",
      "status","expires_at","redeemed_contact_id","membership_id","redeemed_at","revocation_reason","revoked_at","created_at","updated_at", "scope_snapshot","scope_sources"],
    "excludedColumns": ["token_hash","idempotency_key","request_fingerprint", "scope_snapshot","scope_sources"],
    "orderBy": "t.id",
    "subjectWhere": "t.nominee_contact_id=$2 OR t.redeemed_contact_id=$2",
    "workspaceWhere": "true",
    "subjectRedactions": {
      "nominee_contact_id": "CASE WHEN t.nominee_contact_id=$2 THEN t.nominee_contact_id ELSE NULL END",
      "redeemed_contact_id": "CASE WHEN t.redeemed_contact_id=$2 THEN t.redeemed_contact_id ELSE NULL END"
    },
    "transforms": {},
    "reason": "Invitation lifecycle evidence is attributable to the nominee; the bearer-token digest and replay identifiers are always excluded."
  },
  {
    "domain": "association_membership_offline_rescues",
    "columns": [
      "id",
      "workspace_id",
      "contact_id",
      "plan_id",
      "idempotency_key",
      "request_fingerprint",
      "status",
      "amount_minor",
      "currency",
      "starts_at",
      "ends_at",
      "due_at",
      "reason",
      "membership_id",
      "settlement_request_id",
      "settlement_fingerprint",
      "settlement_method",
      "settlement_reference",
      "settlement_occurred_at",
      "settlement_note",
      "settlement_by_user_id",
      "reversal_request_id",
      "reversal_fingerprint",
      "reversal_reference",
      "reversal_occurred_at",
      "reversal_reason",
      "reversed_by_user_id",
      "cancellation_request_id",
      "cancellation_fingerprint",
      "cancellation_reason",
      "cancelled_by_user_id",
      "created_by_user_id",
      "created_at",
      "updated_at", "scope_snapshot","scope_sources"],
    "excludedColumns": [ "scope_snapshot","scope_sources"],
    "orderBy": "t.id",
    "subjectWhere": "t.contact_id=$2",
    "workspaceWhere": "true",
    "subjectRedactions": {
      "idempotency_key": "NULL",
      "request_fingerprint": "NULL",
      "reason": "NULL",
      "settlement_request_id": "NULL",
      "settlement_fingerprint": "NULL",
      "settlement_reference": "NULL",
      "settlement_note": "NULL",
      "settlement_by_user_id": "NULL",
      "reversal_request_id": "NULL",
      "reversal_fingerprint": "NULL",
      "reversal_reference": "NULL",
      "reversal_reason": "NULL",
      "reversed_by_user_id": "NULL",
      "cancellation_request_id": "NULL",
      "cancellation_fingerprint": "NULL",
      "cancellation_reason": "NULL",
      "cancelled_by_user_id": "NULL",
      "created_by_user_id": "NULL"
    },
    "transforms": {},
    "reason": "The contact receives status, locked money and access dates; internal review text, evidence references and operator identities are redacted."
  },
  {
    "domain": "association_notification_outbox",
    "columns": [
      "id",
      "workspace_id",
      "source_kind",
      "source_id",
      "template_key",
      "recipient_kind",
      "recipient_ref",
      "payload",
      "status",
      "attempts",
      "next_attempt_at",
      "provider_message_id",
      "last_error",
      "created_at",
      "updated_at",
      "retired_at",
      "retired_from_status", "scope_snapshot", "scope_sources"
    ],
    "excludedColumns": [
      "last_error", "scope_snapshot", "scope_sources"
    ],
    "orderBy": "t.id",
    "subjectWhere": "(t.recipient_kind='contact' AND t.recipient_ref=$2::text) OR ((t.source_kind IN('person','contact','entity') AND t.source_id::text=$2::text) OR (t.source_kind IN('submission','enquiry') AND EXISTS(SELECT 1 FROM association_enquiries q WHERE q.workspace_id=$1 AND (q.id::text=t.source_id::text AND q.contact_id=$2))) OR (t.source_kind IN('membership','entitlement') AND EXISTS(SELECT 1 FROM association_memberships m WHERE m.workspace_id=$1 AND (m.id::text=t.source_id::text AND m.contact_id=$2))) OR (t.source_kind IN('participation','registration') AND EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND (r.id::text=t.source_id::text AND r.attendee_contact_id=$2))) OR (t.source_kind='order' AND EXISTS(SELECT 1 FROM association_orders o WHERE o.workspace_id=$1 AND (o.id::text=t.source_id::text AND (o.contact_id=$2 OR EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND (r.order_id=o.id AND r.attendee_contact_id=$2)))))))",
    "workspaceWhere": "true",
    "subjectRedactions": {
      "recipient_ref": "CASE WHEN t.recipient_kind='contact' AND t.recipient_ref=$2::text THEN t.recipient_ref ELSE NULL END",
      "payload": "'{}'::jsonb",
      "provider_message_id": "NULL",
      "source_id": "CASE WHEN EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND e.kind='person' AND e.id<>$2 AND e.id::text=t.source_id::text) THEN NULL ELSE t.source_id END"
    },
    "transforms": {},
    "reason": "Notification state is not proof of delivery; shared recipient/payload fields are redacted."
  },
  {
    "domain": "association_order_lines",
    "columns": [
      "id",
      "workspace_id",
      "order_id",
      "ticket_id",
      "quantity",
      "unit_price_minor",
      "discount_minor",
      "member_discount_minor",
      "promotion_discount_minor",
      "source_discount_minor",
      "line_total_minor",
      "pricing_basis",
      "eligible_membership_id",
      "created_at"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "EXISTS(SELECT 1 FROM association_orders o WHERE o.workspace_id=$1 AND (o.id::text=t.order_id::text AND (o.contact_id=$2 OR EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND (r.order_id=o.id AND r.attendee_contact_id=$2)))))",
    "workspaceWhere": "true",
    "subjectRedactions": {
      "eligible_membership_id": "CASE WHEN EXISTS(SELECT 1 FROM association_memberships m WHERE m.workspace_id=$1 AND (m.id::text=t.eligible_membership_id::text AND m.contact_id=$2)) THEN t.eligible_membership_id ELSE NULL END"
    },
    "transforms": {},
    "reason": "A different buyer membership reference is redacted."
  },
  {
    "domain": "association_orders",
    "columns": [
      "id",
      "workspace_id",
      "contact_id",
      "idempotency_key",
      "request_fingerprint",
      "status",
      "currency",
      "subtotal_minor",
      "discount_minor",
      "total_minor",
      "refunded_minor",
      "refund_state",
      "dispute_state",
      "reservation_expires_at",
      "provider",
      "provider_reference",
      "source_system",
      "source_site",
      "source_order_id",
      "source_occurred_at",
      "source_order_status",
      "source_import",
      "promotion_id",
      "promotion_snapshot",
      "metadata",
      "created_at",
      "updated_at", "scope_snapshot","scope_sources"],
    "excludedColumns": [ "scope_snapshot","scope_sources"],
    "orderBy": "t.id",
    "subjectWhere": "EXISTS(SELECT 1 FROM association_orders o WHERE o.workspace_id=$1 AND (o.id::text=t.id::text AND (o.contact_id=$2 OR EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND (r.order_id=o.id AND r.attendee_contact_id=$2)))))",
    "workspaceWhere": "true",
    "subjectRedactions": {
      "contact_id": "CASE WHEN t.contact_id=$2 THEN t.contact_id ELSE NULL END",
      "metadata": "'{}'::jsonb",
      "provider_reference": "CASE WHEN t.contact_id=$2 THEN t.provider_reference ELSE NULL END",
      "source_order_id": "CASE WHEN t.contact_id=$2 THEN t.source_order_id ELSE NULL END",
      "idempotency_key": "NULL",
      "request_fingerprint": "NULL"
    },
    "transforms": {},
    "reason": "Shared order financial context remains; buyer identity and unpartitioned metadata are redacted."
  },
  {
    "domain": "association_provider_events",
    "columns": [
      "id",
      "workspace_id",
      "order_id",
      "provider",
      "provider_event_id",
      "target_status",
      "provider_reference",
      "occurred_at",
      "metadata",
      "created_at",
      "request_fingerprint",
      "event_kind",
      "provider_adjustment_reference",
      "financial_status",
      "financial_amount_minor",
      "financial_currency"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "EXISTS(SELECT 1 FROM association_orders o WHERE o.workspace_id=$1 AND (o.id::text=t.order_id::text AND (o.contact_id=$2 OR EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND (r.order_id=o.id AND r.attendee_contact_id=$2)))))",
    "workspaceWhere": "true",
    "subjectRedactions": {
      "metadata": "'{}'::jsonb",
      "provider_reference": "NULL",
      "provider_event_id": "NULL",
      "provider_adjustment_reference": "NULL",
      "request_fingerprint": "NULL"
    },
    "transforms": {},
    "reason": "Normalized provider status evidence remains; shared provider references and payload are redacted."
  },
  {
    "domain": "association_registrations",
    "columns": [
      "id",
      "workspace_id",
      "order_id",
      "order_line_id",
      "event_id",
      "ticket_id",
      "attendee_contact_id",
      "attendee_name",
      "attendee_email",
      "attendee_metadata",
      "eligible_membership_id",
      "status",
      "reservation_expires_at",
      "checked_in_at",
      "created_at",
      "updated_at",
      "source_kind",
      "source_id",
      "request_fingerprint",
      "historical_import", "scope_snapshot","scope_sources"],
    "excludedColumns": [ "scope_snapshot","scope_sources"],
    "orderBy": "t.id",
    "subjectWhere": "t.attendee_contact_id=$2 OR EXISTS(SELECT 1 FROM association_orders o WHERE o.workspace_id=$1 AND (o.id::text=t.order_id::text AND (o.contact_id=$2 OR EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND (r.order_id=o.id AND r.attendee_contact_id=$2)))))",
    "workspaceWhere": "true",
    "subjectRedactions": {
      "attendee_contact_id": "CASE WHEN t.attendee_contact_id=$2 THEN t.attendee_contact_id ELSE NULL END",
      "attendee_name": "CASE WHEN t.attendee_contact_id=$2 THEN t.attendee_name ELSE NULL END",
      "attendee_email": "CASE WHEN t.attendee_contact_id=$2 THEN t.attendee_email ELSE NULL END",
      "attendee_metadata": "CASE WHEN t.attendee_contact_id=$2 THEN t.attendee_metadata ELSE NULL END",
      "eligible_membership_id": "CASE WHEN EXISTS(SELECT 1 FROM association_memberships m WHERE m.workspace_id=$1 AND m.id=t.eligible_membership_id AND m.contact_id=$2) THEN t.eligible_membership_id ELSE NULL END",
      "source_id": "CASE WHEN t.attendee_contact_id=$2 THEN t.source_id ELSE NULL END",
      "request_fingerprint": "NULL"
    },
    "transforms": {},
    "reason": "Other attendees remain status/financial-context rows with all personal fields redacted."
  },
  {
    "domain": "association_ticket_types",
    "columns": [
      "id",
      "workspace_id",
      "event_id",
      "ticket_key",
      "name",
      "currency",
      "price_minor",
      "member_price_minor",
      "eligible_plan_keys",
      "eligibility_required",
      "eligibility_scope",
      "capacity",
      "per_order_limit",
      "sale_starts_at",
      "sale_ends_at",
      "status",
      "created_at",
      "updated_at"
    ],
    "excludedColumns": [],
    ...subjectAttributedRows("EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND (r.ticket_id=t.id AND (r.attendee_contact_id=$2 OR EXISTS(SELECT 1 FROM association_orders o WHERE o.workspace_id=$1 AND (o.id::text=r.order_id::text AND (o.contact_id=$2 OR EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND (r.order_id=o.id AND r.attendee_contact_id=$2))))))))"),
  },
  {
    "domain": "brain_row_versions",
    "columns": [
      "id",
      "primitive",
      "row_id",
      "version_no",
      "before_image",
      "erased_at",
      "valid_from",
      "valid_to",
      "mutation_actor",
      "mutation_reason",
      "mutation_event_id",
      "sensitivity",
      "workspace_id",
      "created_at"
    ],
    "excludedColumns": [],
    "workspacePredicate": "((t.workspace_id=$1 OR (t.workspace_id IS NULL AND EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND e.id=t.row_id AND e.kind IN('person','company','deal'))))) OR (t.workspace_id IS NULL AND t.primitive='task' AND EXISTS(SELECT 1 FROM tasks p WHERE p.workspace_id=$1 AND p.id=t.row_id))",
    "workspaceWhere": "(t.primitive='task' AND t.row_id IN(SELECT id FROM pg_temp.crm_privacy_copy_tasks)) OR t.primitive IN('contact','company','deal') OR (t.primitive='entity' AND (t.before_image->>'kind' IN('person','company','deal') OR EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND e.id=t.row_id AND e.kind IN('person','company','deal'))))",
    "subjectWhere": "(t.primitive IN('entity','contact','company','deal') AND t.row_id=$2) OR (t.primitive='task' AND t.row_id IN(SELECT id FROM pg_temp.crm_privacy_copy_tasks))",
    "subjectRedactions": {
      "before_image": "CASE WHEN t.primitive='task' AND EXISTS(SELECT 1 FROM pg_temp.crm_privacy_copy_tasks s WHERE s.id=t.row_id AND s.shared) THEN NULL ELSE t.before_image END",
      "mutation_reason": "CASE WHEN t.primitive='task' AND EXISTS(SELECT 1 FROM pg_temp.crm_privacy_copy_tasks s WHERE s.id=t.row_id AND s.shared) THEN NULL ELSE t.mutation_reason END"
    },
    "transforms": {},
    "orderBy": "t.id",
    "reason": "CRM history follows the explicit row id; a legacy missing workspace is resolved only through its current canonical CRM parent."
  },
  {
    "domain": "correction_audit",
    "columns": [
      "id",
      "workspace_id",
      "action",
      "primitive",
      "row_id",
      "actor_user_id",
      "reason",
      "ticket_reference",
      "row_snapshot",
      "detail",
      "created_at"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "(t.primitive IN('entity','contact','company','deal') AND t.row_id=$2) OR (t.primitive='task' AND t.row_id IN(SELECT id FROM pg_temp.crm_privacy_copy_tasks))",
    "workspaceWhere": "(t.primitive='task' AND t.row_id IN(SELECT id FROM pg_temp.crm_privacy_copy_tasks)) OR t.primitive IN('contact','company','deal') OR (t.primitive='entity' AND (t.row_snapshot->>'kind' IN('person','company','deal') OR EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND e.id=t.row_id AND e.kind IN('person','company','deal'))))",
    "subjectRedactions": {
      "reason": "CASE WHEN t.primitive='task' AND EXISTS(SELECT 1 FROM pg_temp.crm_privacy_copy_tasks s WHERE s.id=t.row_id AND s.shared) THEN NULL ELSE t.reason END",
      "ticket_reference": "CASE WHEN t.primitive='task' AND EXISTS(SELECT 1 FROM pg_temp.crm_privacy_copy_tasks s WHERE s.id=t.row_id AND s.shared) THEN NULL ELSE t.ticket_reference END",
      "row_snapshot": "CASE WHEN t.primitive='task' AND EXISTS(SELECT 1 FROM pg_temp.crm_privacy_copy_tasks s WHERE s.id=t.row_id AND s.shared) THEN NULL ELSE t.row_snapshot END",
      "detail": "CASE WHEN t.primitive='task' AND EXISTS(SELECT 1 FROM pg_temp.crm_privacy_copy_tasks s WHERE s.id=t.row_id AND s.shared) THEN NULL ELSE t.detail END"
    },
    "transforms": {},
    "reason": "Rows follow explicit CRM attribution."
  },
  {
    "domain": "crm_activities",
    "columns": [
      "id",
      "workspace_id",
      "entity_id",
      "activity_type",
      "direction",
      "occurred_at",
      "subject",
      "summary",
      "source_kind",
      "source_id",
      "actor_user_id",
      "actor_assistant_id",
      "metadata",
      "created_at",
      "user_id", "assistant_id", "sensitivity", "compartments", "project_ids",
      "source_scope_version", "scope_origin", "scope_held"
    ],
    "excludedColumns": ["user_id", "assistant_id", "sensitivity", "compartments", "project_ids", "source_scope_version", "scope_origin", "scope_held"],
    "orderBy": "t.id",
    "subjectWhere": "t.entity_id=$2",
    "workspaceWhere": "EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND (e.id::text=t.entity_id::text AND e.kind IN('person','company','deal')))",
    "subjectRedactions": {
      "metadata": "'{}'::jsonb",
      "subject": "CASE WHEN t.activity_type='message' THEN NULL ELSE t.subject END",
      "summary": "CASE WHEN t.activity_type='message' THEN NULL ELSE t.summary END"
    },
    "transforms": {},
    "reason": "Message content and arbitrary activity metadata cannot isolate unrelated participants. Saved audience columns are internal security metadata."
  },
  {
    "domain": "crm_address_suppression_tombstones",
    "columns": [
      "id",
      "workspace_id",
      "key_version",
      "address_hmac",
      "key_check",
      "channel",
      "purpose_key",
      "reason_code",
      "occurred_at",
      "policy_version",
      "created_at",
      "expires_at",
      "released_at",
      "release_evidence_kind",
      "release_evidence_id"
    ],
    "excludedColumns": [
      "address_hmac",
      "key_check"
    ],
    "orderBy": "t.id",
    "subjectWhere": "EXISTS(SELECT 1 FROM pg_temp.crm_privacy_suppression_matches h WHERE h.channel=t.channel AND h.key_version=t.key_version AND h.address_hmac=t.address_hmac)",
    "workspaceWhere": "true",
    "subjectRedactions": {},
    "transforms": {},
    "reason": "Matched retained suppression state excludes workspace HMAC/key material."
  },
  {
    "domain": "crm_consent_purpose_versions",
    "columns": [
      "id",
      "workspace_id",
      "purpose_id",
      "version",
      "wording_snapshot",
      "wording_hash",
      "default_locale",
      "locale_wordings",
      "locale_wording_hashes",
      "created_at"
    ],
    "excludedColumns": [],
    ...subjectAttributedRows("EXISTS(SELECT 1 FROM association_consent_events c WHERE c.workspace_id=$1 AND (c.contact_id=$2 AND (c.wording_version_id=t.id OR (c.purpose_id=t.purpose_id AND c.wording_version=t.version))))"),
  },
  {
    "domain": "crm_consent_purposes",
    "columns": [
      "id",
      "workspace_id",
      "purpose_key",
      "label",
      "description",
      "requires_consent",
      "applicable_channels",
      "active_wording_version",
      "wording_snapshot",
      "wording_hash",
      "archived_at",
      "created_by_user_id",
      "created_at",
      "updated_at",
      "default_locale",
      "locale_wordings",
      "locale_wording_hashes"
    ],
    "excludedColumns": [],
    ...subjectAttributedRows("EXISTS(SELECT 1 FROM association_consent_events c WHERE c.workspace_id=$1 AND (c.contact_id=$2 AND (c.purpose_id=t.id OR c.purpose=t.purpose_key)))"),
  },
  {
    "domain": "crm_deal_contacts",
    "columns": [
      "workspace_id",
      "deal_id",
      "contact_id",
      "role",
      "is_primary",
      "created_by",
      "created_at"
    ],
    "excludedColumns": [],
    "orderBy": "t.deal_id,t.contact_id",
    "subjectWhere": "t.contact_id=$2",
    "workspaceWhere": "true",
    "subjectRedactions": {},
    "transforms": {},
    "reason": "Rows follow explicit CRM attribution."
  },
  {
    "domain": "crm_delivery_receipt_contacts",
    "columns": [
      "workspace_id",
      "delivery_id",
      "contact_id"
    ],
    "excludedColumns": [],
    "orderBy": "t.delivery_id,t.contact_id",
    "subjectWhere": "t.contact_id=$2",
    "workspaceWhere": "true",
    "subjectRedactions": {},
    "transforms": {},
    "reason": "Rows follow explicit CRM attribution."
  },
  {
    "domain": "crm_delivery_receipts",
    "columns": [
      "workspace_id",
      "delivery_id",
      "request_hash",
      "connector_instance_id",
      "provider_key",
      "purpose_key",
      "actor_kind",
      "actor_credential_id",
      "acting_user_id",
      "envelope",
      "status",
      "claim_token",
      "claim_deadline",
      "provider_receipt",
      "error_code",
      "accepted_at",
      "confirmed_at",
      "redacted_at",
      "created_at",
      "updated_at"
      ,"scope_snapshot", "scope_sources"
    ],
    "excludedColumns": ["scope_snapshot", "scope_sources",
      "request_hash",
      "claim_token",
      "claim_deadline"
    ],
    "orderBy": "t.delivery_id",
    "subjectWhere": "EXISTS(SELECT 1 FROM crm_delivery_receipt_contacts c WHERE c.workspace_id=$1 AND (c.delivery_id=t.delivery_id AND c.contact_id=$2))",
    "workspaceWhere": "true",
    "subjectRedactions": deliveryReceiptSubjectRedactions(),
    "transforms": {},
    "reason": "Only subject recipients remain. Shared message content, attachments and provider metadata are redacted; acceptance state remains attributable."
  },
  {
    "domain": "crm_domain_event_outbox",
    "columns": [
      "id",
      "workspace_id",
      "event_type",
      "event_key",
      "subject_kind",
      "subject_id",
      "payload",
      "actor_kind",
      "status",
      "attempts",
      "next_attempt_at",
      "lease_owner",
      "leased_until",
      "last_error",
      "occurred_at",
      "created_at",
      "delivered_at",
      "retired_at",
      "retired_from_status",
      "scope_source", "scope_origin", "scope_held", "scope_version", "privacy_scope"],
    "excludedColumns": [
      "lease_owner",
      "leased_until",
      "last_error",
      "scope_source", "scope_origin", "scope_held", "scope_version", "privacy_scope"],
    "orderBy": "t.id",
    "subjectWhere": "((t.subject_kind IN('person','contact','entity') AND t.subject_id::text=$2::text) OR (t.subject_kind IN('submission','enquiry') AND EXISTS(SELECT 1 FROM association_enquiries q WHERE q.workspace_id=$1 AND (q.id::text=t.subject_id::text AND q.contact_id=$2))) OR (t.subject_kind IN('membership','entitlement') AND EXISTS(SELECT 1 FROM association_memberships m WHERE m.workspace_id=$1 AND (m.id::text=t.subject_id::text AND m.contact_id=$2))) OR (t.subject_kind IN('participation','registration') AND EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND (r.id::text=t.subject_id::text AND r.attendee_contact_id=$2))) OR (t.subject_kind='order' AND EXISTS(SELECT 1 FROM association_orders o WHERE o.workspace_id=$1 AND (o.id::text=t.subject_id::text AND (o.contact_id=$2 OR EXISTS(SELECT 1 FROM association_registrations r WHERE r.workspace_id=$1 AND (r.order_id=o.id AND r.attendee_contact_id=$2))))))) OR t.payload->>'contactId'=$2::text",
    "workspaceWhere": "true",
    "subjectRedactions": {
      "payload": "'{}'::jsonb",
      "subject_id": "CASE WHEN EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND e.kind='person' AND e.id<>$2 AND e.id::text=t.subject_id::text) THEN NULL ELSE t.subject_id END"
    },
    "transforms": {},
    "reason": "Typed subject/event state remains; arbitrary event payload is redacted."
  },
  {
    "domain": "crm_email_draft_session_anchors",
    "columns": [
      "session_id",
      "workspace_id",
      "draft_id",
      "updated_at"
    ],
    "excludedColumns": [],
    "orderBy": "t.session_id",
    "subjectWhere": "t.draft_id IN(SELECT id FROM pg_temp.crm_privacy_copy_drafts)",
    "workspaceWhere": "true",
    "subjectRedactions": {},
    "transforms": {},
    "reason": "The complete draft family follows a matching current or historical recipient; shared content is redacted."
  },
  {
    "domain": "crm_email_draft_versions",
    "columns": [
      "id",
      "workspace_id",
      "draft_id",
      "revision",
      "from_address",
      "to_addresses",
      "cc_addresses",
      "bcc_addresses",
      "subject",
      "body",
      "created_by_user_id",
      "created_by_assistant_id",
      "source_session_id",
      "created_at",
      "attachment_refs"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "t.draft_id IN(SELECT id FROM pg_temp.crm_privacy_copy_drafts)",
    "workspaceWhere": "true",
    "subjectRedactions": draftSubjectRedactions(),
    "transforms": {},
    "reason": "The complete draft family follows a matching current or historical recipient; shared content is redacted."
  },
  {
    "domain": "crm_email_drafts",
    "columns": [
      "id",
      "workspace_id",
      "status",
      "revision",
      "from_address",
      "to_addresses",
      "cc_addresses",
      "bcc_addresses",
      "subject",
      "body",
      "created_by_user_id",
      "created_by_assistant_id",
      "source_session_id",
      "created_at",
      "updated_at",
      "attachment_refs"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "t.id IN(SELECT id FROM pg_temp.crm_privacy_copy_drafts)",
    "workspaceWhere": "true",
    "subjectRedactions": draftSubjectRedactions(),
    "transforms": {},
    "reason": "The complete draft family follows a matching current or historical recipient; shared content is redacted."
  },
  {
    "domain": "crm_entity_separations",
    "columns": [
      "id",
      "workspace_id",
      "left_entity_id",
      "right_entity_id",
      "reason",
      "actor_user_id",
      "sensitivity",
      "created_by_decision_event_id",
      "invalidated_by_decision_event_id",
      "created_at",
      "invalidated_at"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "t.left_entity_id=$2 OR t.right_entity_id=$2",
    "workspaceWhere": "true",
    "subjectRedactions": {
      "left_entity_id": "CASE WHEN t.left_entity_id=$2 THEN t.left_entity_id ELSE NULL END",
      "right_entity_id": "CASE WHEN t.right_entity_id=$2 THEN t.right_entity_id ELSE NULL END",
      "reason": "NULL"
    },
    "transforms": {},
    "reason": "The other separated identity and free-form reason are redacted."
  },
  {
    "domain": "crm_field_definitions",
    "columns": [
      "id",
      "workspace_id",
      "entity_kind",
      "field_key",
      "label",
      "field_type",
      "options",
      "is_required",
      "position",
      "archived_at",
      "created_by",
      "created_at",
      "updated_at"
    ],
    "excludedColumns": [],
    ...subjectAttributedRows("t.entity_kind='person'"),
  },
  {
    "domain": "crm_identity_bindings",
    "columns": [
      "id",
      "workspace_id",
      "provider",
      "provider_instance_key",
      "subject_id",
      "entity_id",
      "sensitivity",
      "bound_by_decision_event_id",
      "revoked_by_decision_event_id",
      "bound_at",
      "revoked_at",
      "created_at"
    ],
    "excludedColumns": [],
    ...subjectAttributedRows("t.entity_id=$2"),
  },
  {
    "domain": "crm_import_chunks",
    "columns": [
      "id",
      "workspace_id",
      "job_id",
      "chunk_index",
      "input_hash",
      "status",
      "processed_rows",
      "succeeded_rows",
      "failed_rows",
      "started_at",
      "completed_at",
      "created_at"
    ],
    "excludedColumns": [],
    ...subjectAttributedRows("EXISTS(SELECT 1 FROM crm_import_rows r WHERE r.workspace_id=$1 AND (r.job_id=t.job_id AND r.entity_id=$2))"),
  },
  {
    "domain": "crm_import_errors",
    "columns": [
      "id",
      "workspace_id",
      "job_id",
      "row_number",
      "error_code",
      "field_key",
      "message",
      "row_snapshot",
      "created_at"
    ],
    "excludedColumns": [],
    ...subjectAttributedRows("EXISTS(SELECT 1 FROM crm_import_rows r WHERE r.workspace_id=$1 AND (r.job_id=t.job_id AND r.row_number=t.row_number AND r.entity_id=$2))"),
  },
  {
    "domain": "crm_import_jobs",
    "columns": [
      "id",
      "workspace_id",
      "staged_file_id",
      "entity_kind",
      "status",
      "mapping",
      "mapping_hash",
      "source_hash",
      "trusted_identity",
      "total_rows",
      "processed_rows",
      "succeeded_rows",
      "failed_rows",
      "next_chunk_index",
      "created_by_user_id",
      "confirmed_by_user_id",
      "created_at",
      "updated_at",
      "completed_at",
      "source_id",
      "integration_credential_id",
      "integration_grants",
      "confirmation_key",
      "privacy_erased",
      "privacy_erased_at"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "EXISTS(SELECT 1 FROM crm_import_rows r WHERE r.workspace_id=$1 AND (r.job_id=t.id AND r.entity_id=$2))",
    "workspaceWhere": "true",
    "subjectRedactions": {
      "integration_grants": "NULL",
      "confirmation_key": "NULL"
    },
    "transforms": {},
    "reason": "Job configuration and lineage remain without a credential-grant snapshot."
  },
  {
    "domain": "crm_import_rows",
    "columns": [
      "id",
      "workspace_id",
      "job_id",
      "row_number",
      "input_hash",
      "status",
      "entity_id",
      "result_refs",
      "created_at",
      "updated_at"
    ],
    "excludedColumns": [],
    ...subjectAttributedRows("t.entity_id=$2"),
  },
  {
    "domain": "crm_import_sources",
    "columns": [
      "id",
      "workspace_id",
      "source_key",
      "content_bytes",
      "source_hash",
      "credential_id",
      "integration_grants",
      "created_at",
      "privacy_lineage_version",
      "privacy_erased",
      "retired_at",
      "replay_expires_at",
      "replay_policy_version"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "t.id IN(SELECT id FROM pg_temp.crm_privacy_copy_import_sources)",
    "workspaceWhere": "true",
    "subjectRedactions": {
      "content_bytes": "NULL",
      "integration_grants": "NULL"
    },
    "transforms": {
      "content_bytes": "jsonb_build_object('encoding','base64','data',encode(t.content_bytes,'base64'))"
    },
    "reason": "Shared source bytes are redacted; import rows and source inventory provide explicit lineage."
  },
  {
    domain: 'crm_import_csv_indexes',
    columns: ['id', 'workspace_id', 'staged_file_id', 'source_id', 'source_version', 'parser_version', 'claim_token', 'claim_expires_at', 'source_hash', 'total_rows', 'headers'],
    excludedColumns: ['claim_token', 'headers'],
    orderBy: 't.id', workspaceWhere: 'false', subjectWhere: null, subjectRedactions: {}, transforms: {},
    reason: 'The processing index is derived from the authoritative source and is erased with it.',
  },
  {
    domain: 'crm_import_csv_index_chunks',
    columns: ['index_id', 'chunk_index', 'start_byte', 'end_byte', 'chunk_hash', 'staged_bytes'],
    excludedColumns: ['staged_bytes'],
    orderBy: 't.index_id,t.chunk_index', workspacePredicate: 'false', workspaceWhere: 'false', subjectWhere: null,
    subjectRedactions: {}, transforms: {},
    reason: 'The processing chunks duplicate the original source and are erased with it.',
  },
  {
    "domain": "crm_intake_credential_definitions",
    "columns": [
      "workspace_id",
      "credential_id",
      "definition_id",
      "created_at"
    ],
    "excludedColumns": [],
    ...workspaceOnlyConfiguration("t.credential_id,t.definition_id"),
  },
  {
    "domain": "crm_intake_credentials",
    "columns": [
      "id",
      "workspace_id",
      "label",
      "secret_prefix",
      "secret_hash",
      "created_by_user_id",
      "revoked_at",
      "last_used_at",
      "created_at",
      "replay_scope_id",
      "rotated_from_credential_id",
      "department_binding"
    ],
    "excludedColumns": [
      "secret_hash", "department_binding"
    ],
    ...workspaceOnlyConfiguration("t.id"),
  },
  {
    "domain": "crm_intake_definition_versions",
    "columns": [
      "id",
      "workspace_id",
      "definition_id",
      "version",
      "field_catalog",
      "identity_policy",
      "allowed_identity_provider",
      "consent_mappings",
      "queue_key",
      "owner_user_id",
      "follow_up_task_template",
      "follow_up_due_minutes",
      "max_payload_bytes",
      "workflow_hint",
      "schema_hash",
      "schema_snapshot",
      "created_by_user_id",
      "created_at"
    ],
    "excludedColumns": [],
    ...subjectAttributedRows("EXISTS(SELECT 1 FROM association_enquiries q WHERE q.workspace_id=$1 AND (q.contact_id=$2 AND q.definition_version_id=t.id))"),
  },
  {
    "domain": "crm_intake_definitions",
    "columns": [
      "id",
      "workspace_id",
      "definition_key",
      "label",
      "active",
      "current_version",
      "created_by_user_id",
      "created_at",
      "updated_at"
    ],
    "excludedColumns": [],
    ...subjectAttributedRows("EXISTS(SELECT 1 FROM association_enquiries q WHERE q.workspace_id=$1 AND (q.contact_id=$2 AND q.definition_id=t.id))"),
  },
  {
    "domain": "crm_intake_idempotency",
    "columns": [
      "id",
      "workspace_id",
      "credential_id",
      "actor_scope",
      "definition_id",
      "idempotency_key",
      "request_hash",
      "status",
      "submission_id",
      "contact_id",
      "follow_up_task_id",
      "created_at",
      "committed_at",
      "replay_policy_version",
      "replay_expires_at",
      "retired_at"
    ],
    "excludedColumns": [
      "request_hash",
      "idempotency_key",
      "actor_scope"
    ],
    ...subjectAttributedRows("t.contact_id=$2"),
  },
  {
    "domain": "crm_integration_credential_grants",
    "columns": [
      "workspace_id",
      "credential_id",
      "operation",
      "selectors",
      "created_at"
    ],
    "excludedColumns": [],
    ...workspaceOnlyConfiguration("t.credential_id,t.operation"),
  },
  {
    "domain": "crm_integration_credentials",
    "columns": [
      "id",
      "workspace_id",
      "label",
      "secret_prefix",
      "secret_hash",
      "expires_at",
      "revoked_at",
      "created_by_user_id",
      "created_at",
      "last_used_at",
      "department_binding",
      "request_id",
      "request_fingerprint"
    ],
    "excludedColumns": [
      "secret_hash",
      "department_binding",
      "request_id",
      "request_fingerprint"
    ],
    ...workspaceOnlyConfiguration("t.id"),
  },
  {
    "domain": "crm_mailbox_integration_grants",
    "columns": [
      "id",
      "workspace_id",
      "credential_id",
      "connector_instance_id",
      "version",
      "enabled",
      "approved_by_user_id",
      "created_at",
      "updated_at"
    ],
    "excludedColumns": [],
    ...workspaceOnlyConfiguration("t.id"),
  },
  {
    "domain": "crm_managed_mailbox_policies",
    "columns": [
      "id",
      "workspace_id",
      "connector_instance_id",
      "provider_key",
      "version",
      "managed",
      "purpose_keys",
      "template_purposes",
      "approved_by_user_id",
      "created_at",
      "updated_at"
    ],
    "excludedColumns": [],
    ...workspaceOnlyConfiguration("t.id"),
  },
  {
    "domain": "crm_pipeline_stages",
    "columns": [
      "id",
      "workspace_id",
      "pipeline_id",
      "name",
      "legacy_key",
      "category",
      "position",
      "probability",
      "required_fields",
      "created_at",
      "updated_at",
      "archived_at"
    ],
    "excludedColumns": [],
    ...workspaceOnlyConfiguration("t.id"),
  },
  {
    "domain": "crm_pipelines",
    "columns": [
      "id",
      "workspace_id",
      "name",
      "is_default",
      "position",
      "created_by",
      "created_at",
      "updated_at",
      "archived_at"
    ],
    "excludedColumns": [],
    ...workspaceOnlyConfiguration("t.id"),
  },
  {
    "domain": "crm_privacy_policies",
    "columns": [
      "id",
      "workspace_id",
      "version",
      "policy",
      "approved_by_user_id",
      "created_at"
    ],
    "excludedColumns": [],
    ...workspaceOnlyConfiguration("t.id"),
  },
  {
    domain:'crm_import_file_cleanups',
    columns:['id','workspace_id','owner_user_id','file_id','before_at','policy_version','snapshot_hash','preview_hash','summary','status',
      'storage_uri','attempts','next_attempt_at','lease_token','leased_until','error_code','created_at','expires_at','queued_at','completed_at','replay_expires_at','scope_snapshot'],
    excludedColumns:['scope_snapshot','snapshot_hash','preview_hash','storage_uri','lease_token'],workspaceWhere:'true',subjectWhere:null,
    subjectRedactions:{},transforms:{},orderBy:'t.id',reason:'Workspace source cleanup receipts; private locators and approval/lease tokens are excluded.'
  },
  {
    domain:'crm_retention_runs',
    columns:['id','workspace_id','owner_user_id','policy_version','mode','before_at','captured_at','expires_at',
      'snapshot_hash','preview_hash','summary','status','receipt','error_code','completed_at','created_at','scope_snapshot'],
    excludedColumns:['scope_snapshot','snapshot_hash','preview_hash'],workspaceWhere:'true',subjectWhere:null,
    subjectRedactions:{},transforms:{},orderBy:'t.id',
    reason:'Content-free workspace retention reports; approval hashes are private.'
  },
  {
    "domain": "crm_privacy_previews",
    "columns": [
      "id",
      "workspace_id",
      "owner_user_id",
      "subject_id",
      "request_hash",
      "snapshot_hash",
      "preview_hash",
      "policy_version",
      "domain_summary",
      "blockers",
      "status",
      "created_at",
      "expires_at",
      "consumed_at",
      "receipt", "scope_snapshot"],
    "excludedColumns": [
      "request_hash",
      "snapshot_hash",
      "preview_hash", "scope_snapshot"],
    "workspaceWhere": "true",
    "subjectWhere": "t.subject_id=$2",
    "subjectRedactions": {},
    "transforms": {},
    "orderBy": "t.id",
    "reason": "Approval hashes remain private; content-free review and consumption metadata is included."
  },
  {
    "domain": "crm_saved_views",
    "columns": [
      "id",
      "workspace_id",
      "owner_user_id",
      "name",
      "section",
      "query_state",
      "position",
      "created_at",
      "updated_at"
    ],
    "excludedColumns": [],
    ...workspaceOnlyConfiguration("t.id"),
  },
  {
    "domain": "crm_segments",
    "columns": [
      "id",
      "workspace_id",
      "segment_key",
      "name",
      "description",
      "entity_kind",
      "predicate",
      "version",
      "archived_at",
      "created_by_user_id",
      "updated_by_user_id",
      "created_at",
      "updated_at"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "EXISTS(WITH RECURSIVE nodes(node) AS (\n SELECT t.predicate UNION ALL SELECT child FROM nodes CROSS JOIN LATERAL jsonb_array_elements(\n CASE WHEN node->>'type'='group' AND jsonb_typeof(node->'items')='array' THEN node->'items' ELSE '[]'::jsonb END) child\n) SELECT 1 FROM nodes CROSS JOIN LATERAL jsonb_array_elements(\n CASE WHEN jsonb_typeof(node->'value')='array' THEN node->'value' ELSE jsonb_build_array(node->'value') END) value\nWHERE node->>'type'='rule' AND jsonb_typeof(value)='string' AND (\n (node->>'family'='relationship' AND node->>'operator' IN('eq','neq','in','not_in') AND lower(value#>>'{}')=$2::text)\n OR (node->>'family'='base' AND node->>'field'='email' AND node->>'operator' IN('eq','neq','in','not_in','contains','not_contains')\n AND lower(btrim(value#>>'{}')) IN(SELECT lower(btrim(COALESCE(NULLIF(e.attributes->>'email',''),e.canonical_id))) FROM entities e WHERE e.workspace_id=$1 AND e.id=$2 AND COALESCE(NULLIF(e.attributes->>'email',''),e.canonical_id) IS NOT NULL UNION SELECT lower(btrim(i.normalized_value)) FROM entity_external_identities i WHERE i.workspace_id=$1 AND i.entity_id=$2 AND i.identity_kind='email'))))",
    "workspaceWhere": "true",
    "subjectRedactions": {
      "segment_key": "NULL",
      "name": "NULL",
      "description": "NULL",
      "predicate": "NULL"
    },
    "transforms": {},
    "reason": "Exact typed relationship/email references identify shared configuration dependencies; other predicate content is redacted."
  },
  {
    "domain": "crm_suppression_events",
    "columns": [
      "id",
      "workspace_id",
      "contact_id",
      "channel",
      "action",
      "reason_code",
      "source",
      "actor_kind",
      "actor_credential_id",
      "acting_user_id",
      "provider",
      "provider_event_id",
      "occurred_at",
      "metadata",
      "created_at",
      "request_fingerprint"
      ,"scope_snapshot", "scope_sources"
    ],
    "excludedColumns": ["scope_snapshot", "scope_sources"],
    ...subjectAttributedRows("t.contact_id=$2"),
  },
  {
    "domain": "decision_applications",
    "columns": [
      "id",
      "workspace_id",
      "actor_user_id",
      "assistant_id",
      "operation_kind",
      "operation_id",
      "artifact_refs",
      "source_kind",
      "source_id",
      "visibility",
      "sensitivity",
      "created_at"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "((EXISTS(SELECT 1 FROM decision_events e WHERE e.workspace_id=$1 AND (e.caused_by_application_id=t.id AND (EXISTS(SELECT 1 FROM crm_identity_bindings b WHERE b.workspace_id=$1 AND ((b.bound_by_decision_event_id=e.id OR b.revoked_by_decision_event_id=e.id) AND b.entity_id=$2)) OR EXISTS(SELECT 1 FROM crm_entity_separations s WHERE s.workspace_id=$1 AND ((s.created_by_decision_event_id=e.id OR s.invalidated_by_decision_event_id=e.id) AND (s.left_entity_id=$2 OR s.right_entity_id=$2))) OR EXISTS(SELECT 1 FROM decision_derivations d WHERE d.workspace_id=$1 AND (d.decision_event_id=e.id AND (d.artifact_kind IN('entity','contact','company','deal') AND d.artifact_id::text=$2::text OR (d.artifact_kind='task' AND d.artifact_id IN(SELECT id::text FROM pg_temp.crm_privacy_copy_tasks))))))))) OR EXISTS(SELECT 1 FROM jsonb_array_elements(t.artifact_refs) ref\n WHERE (ref->>'kind' IN('entity','contact','company','deal') AND ref->>'id'=$2::text)\n OR (ref->>'kind'='task' AND ref->>'id' IN(SELECT id::text FROM pg_temp.crm_privacy_copy_tasks)))) OR (t.source_kind IN('entity','contact','company','deal') AND t.source_id=$2::text) OR (t.source_kind='task' AND t.source_id IN(SELECT id::text FROM pg_temp.crm_privacy_copy_tasks))",
    "workspaceWhere": "EXISTS(SELECT 1 FROM decision_events e WHERE e.workspace_id=$1 AND (e.caused_by_application_id=t.id AND (EXISTS(SELECT 1 FROM crm_identity_bindings b WHERE b.workspace_id=$1 AND ((b.bound_by_decision_event_id=e.id OR b.revoked_by_decision_event_id=e.id))) OR EXISTS(SELECT 1 FROM crm_entity_separations s WHERE s.workspace_id=$1 AND ((s.created_by_decision_event_id=e.id OR s.invalidated_by_decision_event_id=e.id))) OR EXISTS(SELECT 1 FROM decision_derivations d WHERE d.workspace_id=$1 AND (d.decision_event_id=e.id AND d.artifact_kind IN('entity','contact','company','deal') AND EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND (e.id::text=d.artifact_id::text AND e.kind IN('person','company','deal'))))))))",
    "subjectRedactions": {
      "artifact_refs": "'[]'::jsonb",
      "source_id": "NULL"
    },
    "transforms": {},
    "reason": "Multi-artifact application references are redacted."
  },
  {
    "domain": "decision_derivations",
    "columns": [
      "id",
      "decision_event_id",
      "workspace_id",
      "artifact_kind",
      "artifact_id",
      "relation",
      "created_at"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "(t.artifact_kind IN('entity','contact') AND t.artifact_id::text=$2::text) OR (t.artifact_kind='task' AND t.artifact_id IN(SELECT id::text FROM pg_temp.crm_privacy_copy_tasks))",
    "workspaceWhere": "EXISTS(SELECT 1 FROM crm_identity_bindings b WHERE b.workspace_id=$1 AND ((b.bound_by_decision_event_id=t.decision_event_id OR b.revoked_by_decision_event_id=t.decision_event_id))) OR EXISTS(SELECT 1 FROM crm_entity_separations s WHERE s.workspace_id=$1 AND ((s.created_by_decision_event_id=t.decision_event_id OR s.invalidated_by_decision_event_id=t.decision_event_id))) OR EXISTS(SELECT 1 FROM decision_derivations d WHERE d.workspace_id=$1 AND (d.decision_event_id=t.decision_event_id AND d.artifact_kind IN('entity','contact','company','deal') AND EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND (e.id::text=d.artifact_id::text AND e.kind IN('person','company','deal')))))",
    "subjectRedactions": {},
    "transforms": {},
    "reason": "Rows follow explicit CRM attribution."
  },
  {
    "domain": "decision_events",
    "columns": [
      "id",
      "idempotency_key",
      "workspace_id",
      "actor_user_id",
      "assistant_id",
      "session_id",
      "event_kind",
      "schema_version",
      "source_kind",
      "source_id",
      "declared_scope",
      "visibility",
      "sensitivity",
      "reason",
      "payload",
      "caused_by_event_id",
      "caused_by_application_id",
      "reverses_event_id",
      "created_at"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "(EXISTS(SELECT 1 FROM crm_identity_bindings b WHERE b.workspace_id=$1 AND ((b.bound_by_decision_event_id=t.id OR b.revoked_by_decision_event_id=t.id) AND b.entity_id=$2)) OR EXISTS(SELECT 1 FROM crm_entity_separations s WHERE s.workspace_id=$1 AND ((s.created_by_decision_event_id=t.id OR s.invalidated_by_decision_event_id=t.id) AND (s.left_entity_id=$2 OR s.right_entity_id=$2))) OR EXISTS(SELECT 1 FROM decision_derivations d WHERE d.workspace_id=$1 AND (d.decision_event_id=t.id AND (d.artifact_kind IN('entity','contact','company','deal') AND d.artifact_id::text=$2::text OR (d.artifact_kind='task' AND d.artifact_id IN(SELECT id::text FROM pg_temp.crm_privacy_copy_tasks)))))) OR (t.source_kind IN('entity','contact','company','deal') AND t.source_id=$2::text) OR (t.source_kind='task' AND t.source_id IN(SELECT id::text FROM pg_temp.crm_privacy_copy_tasks))",
    "workspaceWhere": "EXISTS(SELECT 1 FROM crm_identity_bindings b WHERE b.workspace_id=$1 AND ((b.bound_by_decision_event_id=t.id OR b.revoked_by_decision_event_id=t.id))) OR EXISTS(SELECT 1 FROM crm_entity_separations s WHERE s.workspace_id=$1 AND ((s.created_by_decision_event_id=t.id OR s.invalidated_by_decision_event_id=t.id))) OR EXISTS(SELECT 1 FROM decision_derivations d WHERE d.workspace_id=$1 AND (d.decision_event_id=t.id AND d.artifact_kind IN('entity','contact','company','deal') AND EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND (e.id::text=d.artifact_id::text AND e.kind IN('person','company','deal')))))",
    "subjectRedactions": {
      "payload": "'{}'::jsonb",
      "reason": "NULL",
      "declared_scope": "NULL"
    },
    "transforms": {},
    "reason": "Decision payloads can contain several people; the attributable decision receipt remains."
  },
  {
    "domain": "entities",
    "columns": [
      "id",
      "kind",
      "display_name",
      "canonical_id",
      "sensitivity",
      "user_id",
      "assistant_id",
      "workspace_id",
      "created_by_user_id",
      "created_by_assistant_id",
      "source_episode_id",
      "source",
      "verified_by_user_id",
      "verified_at",
      "valid_from",
      "valid_to",
      "superseded_by",
      "retracted_at",
      "retracted_reason",
      "retracted_by",
      "attributes",
      "centrality",
      "centrality_computed_at",
      "embedding",
      "embedding_model_id",
      "content_hash",
      "embedding_failed_at",
      "embedding_failure_reason",
      "embedding_updated_at",
      "created_at",
      "updated_at",
      "aliases",
      "compartments",
      "source_session_id",
      "project_ids"
    ],
    "excludedColumns": [
      "embedding",
      "embedding_failure_reason"
    ],
    "orderBy": "t.id",
    "subjectWhere": "t.kind='person' AND t.id=$2",
    "workspaceWhere": "t.kind IN('person','company','deal')",
    "subjectRedactions": {},
    "transforms": {},
    "reason": "Rows follow explicit CRM attribution."
  },
  {
    "domain": "entity_external_identities",
    "columns": [
      "id",
      "workspace_id",
      "user_id",
      "provider",
      "identity_kind",
      "normalized_value",
      "original_value",
      "entity_id",
      "attributes",
      "first_seen_run_id",
      "last_seen_run_id",
      "created_at",
      "updated_at"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "t.entity_id=$2",
    "workspaceWhere": "EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND (e.id::text=t.entity_id::text AND e.kind IN('person','company','deal')))",
    "subjectRedactions": {},
    "transforms": {},
    "reason": "Rows follow explicit CRM attribution."
  },
  {
    "domain": "entity_links",
    "columns": [
      "id",
      "source_kind",
      "source_id",
      "target_kind",
      "target_id",
      "edge_type",
      "attributes",
      "source",
      "verified_by_user_id",
      "verified_at",
      "valid_from",
      "valid_to",
      "retracted_at",
      "retracted_reason",
      "source_episode_id",
      "sensitivity",
      "user_id",
      "assistant_id",
      "workspace_id",
      "created_at",
      "compartments",
      "updated_at",
      "project_ids"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "(t.source_kind IN('entity','contact','company','deal') AND t.source_id::text=$2::text OR t.target_kind IN('entity','contact','company','deal') AND t.target_id::text=$2::text) OR (t.source_kind='task' AND t.source_id IN(SELECT id FROM pg_temp.crm_privacy_copy_tasks)) OR (t.target_kind='task' AND t.target_id IN(SELECT id FROM pg_temp.crm_privacy_copy_tasks))",
    "workspaceWhere": "EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND (e.kind IN('person','company','deal') AND ((t.source_kind IN('entity','contact','company','deal') AND t.source_id::text=e.id::text) OR (t.target_kind IN('entity','contact','company','deal') AND t.target_id::text=e.id::text))))",
    "subjectRedactions": {
      "attributes": "'{}'::jsonb",
      "source_id": "CASE WHEN EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND (e.kind='person' AND e.id<>$2 AND e.id::text=t.source_id::text)) THEN NULL ELSE t.source_id END",
      "target_id": "CASE WHEN EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND (e.kind='person' AND e.id<>$2 AND e.id::text=t.target_id::text)) THEN NULL ELSE t.target_id END",
      "retracted_reason": "NULL"
    },
    "transforms": {},
    "reason": "Other-person endpoint ids and unpartitioned edge attributes are redacted."
  },
  {
    "domain": "entity_merges",
    "columns": [
      "id",
      "workspace_id",
      "surviving_id",
      "merged_id",
      "merged_at",
      "merged_by",
      "reason",
      "merged_attributes_snapshot",
      "surviving_attributes_pre_merge",
      "merged_specialization_pointer",
      "cascade_applied",
      "reconciliation_overrides",
      "undone_at",
      "undone_by",
      "undo_reason",
      "cascade_reversed",
      "created_at"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "t.surviving_id=$2 OR t.merged_id=$2",
    "workspaceWhere": "EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND (e.id::text=t.surviving_id::text AND e.kind IN('person','company','deal'))) OR EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND (e.id::text=t.merged_id::text AND e.kind IN('person','company','deal')))",
    "subjectRedactions": {
      "surviving_id": "CASE WHEN t.surviving_id=$2 THEN t.surviving_id ELSE NULL END",
      "merged_id": "CASE WHEN t.merged_id=$2 THEN t.merged_id ELSE NULL END",
      "merged_attributes_snapshot": "CASE WHEN t.merged_id=$2 THEN t.merged_attributes_snapshot ELSE NULL END",
      "surviving_attributes_pre_merge": "CASE WHEN t.surviving_id=$2 THEN t.surviving_attributes_pre_merge ELSE NULL END",
      "reason": "NULL",
      "undo_reason": "NULL",
      "reconciliation_overrides": "NULL",
      "merged_specialization_pointer": "NULL"
    },
    "transforms": {},
    "reason": "Only the subject side of identity-merge history is projected."
  },
  {
    "domain": "tasks",
    "columns": [
      "id",
      "workspace_id",
      "title",
      "status",
      "assignee_id",
      "due",
      "tags",
      "parent_id",
      "external_ref",
      "created_at",
      "updated_at",
      "sensitivity",
      "user_id",
      "assistant_id",
      "created_by_user_id",
      "created_by_assistant_id",
      "source_episode_id",
      "source",
      "verified_by_user_id",
      "verified_at",
      "valid_from",
      "valid_to",
      "superseded_by",
      "retracted_at",
      "retracted_reason",
      "retracted_by",
      "attributes",
      "compartments",
      "source_session_id",
      "source_start_ms",
      "project_ids"
    ],
    "excludedColumns": [],
    "orderBy": "t.id",
    "subjectWhere": "t.id IN(SELECT id FROM pg_temp.crm_privacy_copy_tasks)",
    "workspaceWhere": "t.id IN(SELECT id FROM pg_temp.crm_privacy_copy_tasks)",
    "subjectRedactions": {
      title: privateTaskColumn('title'),
      attributes: privateTaskColumn('attributes'),
      tags: privateTaskColumn('tags'),
      external_ref: privateTaskColumn('external_ref'),
      retracted_reason: privateTaskColumn('retracted_reason')
    },
    "transforms": {},
    "reason": "Explicit CRM task roots, descendant cascades and connected supersession copies."
  },
  {
    "domain": "workflow_runs",
    "columns": [
      "id",
      "workflow_id",
      "workspace_id",
      "triggered_by",
      "trigger_kind",
      "status",
      "input",
      "vars",
      "current_step_id",
      "error",
      "started_at",
      "finished_at",
      "last_active_at",
      "outcome",
      "trigger_page_id",
      "claimed_at",
      "claim_attempts",
      "webhook_idempotency_key",
      "webhook_body_sha256",
      "context_group_id",
      "context_project_id",
      "context_compartments",
      "context_project_ids",
      "crm_event_id",
      "source_goal_id",
      "privacy_lineage_version",
      "privacy_erased",
      "privacy_erased_at", "execution_authority","scheduled_job_id","scheduled_job_claim_id","scheduled_job_snapshot",
      "derivation_source_version","derivation_lineage_revision","task_event_evidence","task_event_valid_until",
      "knowledge_event_evidence","page_event_evidence","primitive_event_metadata_verified",
      "routine_intake_context","invocation_authority"],
    // Frozen routine intake (3946) and caller authority (8224) are evidence, not run content.
    "excludedColumns": [
      "webhook_body_sha256", "source_goal_id", "execution_authority","scheduled_job_id","scheduled_job_claim_id","scheduled_job_snapshot",
      "derivation_source_version","derivation_lineage_revision","task_event_evidence","task_event_valid_until",
      "knowledge_event_evidence","page_event_evidence","primitive_event_metadata_verified",
      "routine_intake_context","invocation_authority"],
    "workspaceWhere": "t.id IN(SELECT id FROM pg_temp.crm_privacy_copy_workflows)",
    "subjectWhere": "t.id IN(SELECT id FROM pg_temp.crm_privacy_copy_workflows)",
    "subjectRedactions": {
      "triggered_by": "NULL"
    },
    "transforms": {
      "input": "'{}'::jsonb",
      "vars": "'{}'::jsonb",
      "outcome": "NULL",
      "error": "NULL"
    },
    "orderBy": "t.id",
    "reason": "CRM event workflow lineage is included; arbitrary run content is redacted and remains a review dependency."
  },
  {
    "domain": "workflow_step_runs",
    "columns": [
      "id",
      "run_id",
      "step_id",
      "step_type",
      "status",
      "input",
      "output",
      "error",
      "started_at",
      "finished_at"
    ],
    "excludedColumns": [],
    "workspacePredicate": "EXISTS(SELECT 1 FROM workflow_runs r WHERE r.workspace_id=$1 AND r.id=t.run_id)",
    "workspaceWhere": "t.run_id IN(SELECT id FROM pg_temp.crm_privacy_copy_workflows)",
    "subjectWhere": "t.run_id IN(SELECT id FROM pg_temp.crm_privacy_copy_workflows)",
    "subjectRedactions": {},
    "transforms": {
      "input": "'{}'::jsonb",
      "output": "NULL",
      "error": "NULL"
    },
    "orderBy": "t.id",
    "reason": "Steps follow their CRM-triggered parent run; content is redacted and remains a review dependency."
  },
  {
    "domain": "workflow_run_copy_sources",
    "columns": ["workspace_id","run_id","source_run_id","created_at","blueprint_source","run_scope_evidence","run_source_version"],
    "excludedColumns": ["blueprint_source","run_scope_evidence","run_source_version"],
    "orderBy": "t.run_id,t.source_run_id",
    "workspaceWhere": "t.run_id IN(SELECT id FROM pg_temp.crm_privacy_copy_workflows) OR t.source_run_id IN(SELECT id FROM pg_temp.crm_privacy_copy_workflows)",
    "subjectWhere": "t.run_id IN(SELECT id FROM pg_temp.crm_privacy_copy_workflows) OR t.source_run_id IN(SELECT id FROM pg_temp.crm_privacy_copy_workflows)",
    "subjectRedactions": {"source_run_id":"CASE WHEN t.source_run_id IN(SELECT id FROM pg_temp.crm_privacy_copy_workflows) THEN t.source_run_id ELSE NULL END"},
    "transforms": {},
    "reason": "Immutable outcome-copy lineage; related content is redacted in the run and step domains."
  },
  {
    "domain": "workspace_audit_log",
    "columns": [
      "id",
      "workspace_id",
      "actor_user_id",
      "event_type",
      "subject_id",
      "details",
      "created_at",
      "scope_subject_kind", "scope_sources", "scope_origin", "scope_held", "scope_erased"
    ],
    "excludedColumns": ["scope_subject_kind", "scope_sources", "scope_origin", "scope_held", "scope_erased"],
    "orderBy": "t.id",
    "subjectWhere": "(t.subject_id=$2 OR t.details->>'contactId'=$2::text) OR (t.scope_origin='captured' AND t.scope_sources @> jsonb_build_array(jsonb_build_object('resourceKind','entity','resourceId',$2::text))) OR (t.subject_id IN(SELECT id FROM pg_temp.crm_privacy_copy_tasks) AND (t.event_type LIKE 'crm.%' OR t.event_type LIKE 'association.%' OR t.event_type LIKE 'task.%')) OR (t.event_type LIKE 'workflow.%' AND t.subject_id IN(SELECT id FROM pg_temp.crm_privacy_copy_workflows))",
    "workspaceWhere": "t.event_type LIKE 'crm.%' OR t.event_type LIKE 'association.%' OR t.event_type LIKE 'workspace.module_%' OR (t.event_type LIKE 'workflow.%' AND t.subject_id IN(SELECT id FROM pg_temp.crm_privacy_copy_workflows))",
    "subjectRedactions": {
      "details": "'{}'::jsonb",
      "subject_id": "CASE WHEN EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND e.kind='person' AND e.id<>$2 AND e.id::text=t.subject_id::text) THEN NULL ELSE t.subject_id END"
    },
    "transforms": {},
    "reason": "Only attributable audit metadata shells are included."
  },
  {
    "domain": "workspace_files",
    "columns": [
      "id",
      "workspace_id",
      "path",
      "parent_path",
      "name",
      "title",
      "summary",
      "mime",
      "size_bytes",
      "tags",
      "related_ids",
      "storage_uri",
      "sensitivity",
      "metadata",
      "search_vector",
      "created_by_user_id",
      "created_by_assistant_id",
      "created_at",
      "updated_at",
      "user_id",
      "assistant_id",
      "source_episode_id",
      "source",
      "verified_by_user_id",
      "verified_at",
      "valid_from",
      "valid_to",
      "superseded_by",
      "retracted_at",
      "retracted_reason",
      "retracted_by",
      "embedding",
      "embedding_model_id",
      "content_hash",
      "embedding_failed_at",
      "embedding_failure_reason",
      "embedding_updated_at",
      "compartments",
      "project_ids"
    ],
    "excludedColumns": [
      "embedding",
      "embedding_failure_reason",
      "search_vector",
      "storage_uri"
    ],
    "orderBy": "t.id",
    "subjectWhere": "(EXISTS(SELECT 1 FROM crm_import_jobs j WHERE j.workspace_id=$1 AND (j.staged_file_id=t.id AND EXISTS(SELECT 1 FROM crm_import_rows r WHERE r.workspace_id=$1 AND (r.job_id=j.id AND r.entity_id=$2)))) OR EXISTS(SELECT 1 FROM entity_links l WHERE l.workspace_id=$1 AND ((l.source_kind='file' AND l.source_id::text=t.id::text AND l.target_kind IN('entity','contact','company','deal') AND l.target_id::text=$2::text) OR (l.target_kind='file' AND l.target_id::text=t.id::text AND l.source_kind IN('entity','contact','company','deal') AND l.source_id::text=$2::text))) OR EXISTS(SELECT 1 FROM entity_links l WHERE l.workspace_id=$1 AND (\n (l.source_kind='file' AND l.source_id=t.id AND l.target_kind='task' AND l.target_id IN(SELECT id FROM pg_temp.crm_privacy_copy_tasks))\n OR (l.target_kind='file' AND l.target_id=t.id AND l.source_kind='task' AND l.source_id IN(SELECT id FROM pg_temp.crm_privacy_copy_tasks))))\n OR EXISTS(SELECT 1 FROM crm_email_drafts d JOIN pg_temp.crm_privacy_copy_drafts s ON s.id=d.id,\n unnest(d.attachment_refs) ref WHERE d.workspace_id=$1 AND (ref=t.id::text OR ref=t.path))\n OR EXISTS(SELECT 1 FROM crm_email_draft_versions v JOIN pg_temp.crm_privacy_copy_drafts s ON s.id=v.draft_id,\n unnest(v.attachment_refs) ref WHERE v.workspace_id=$1 AND (ref=t.id::text OR ref=t.path)))",
    "workspaceWhere": "EXISTS(SELECT 1 FROM crm_import_jobs j WHERE j.workspace_id=$1 AND (j.staged_file_id=t.id)) OR EXISTS(SELECT 1 FROM entity_links l WHERE l.workspace_id=$1 AND ((l.source_kind='file' AND l.source_id::text=t.id::text AND EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND (e.id::text=l.target_id::text AND e.kind IN('person','company','deal')))) OR (l.target_kind='file' AND l.target_id::text=t.id::text AND EXISTS(SELECT 1 FROM entities e WHERE e.workspace_id=$1 AND (e.id::text=l.source_id::text AND e.kind IN('person','company','deal'))))))",
    "subjectRedactions": {
      "path": "NULL",
      "parent_path": "NULL",
      "name": "NULL",
      "title": "NULL",
      "summary": "NULL",
      "metadata": "'{}'::jsonb",
      "tags": "'{}'::text[]",
      "related_ids": "'{}'::uuid[]"
    },
    "transforms": {},
    "reason": "CRM-related file inventory remains; shared file content and identifying metadata require separate review."
  },
  {
    "domain": "workspace_modules",
    "columns": [
      "workspace_id",
      "module_key",
      "state",
      "version",
      "enabled_at",
      "disable_requested_at",
      "disabled_at",
      "updated_at",
      "updated_by_user_id"
    ],
    "excludedColumns": [],
    "orderBy": "t.module_key",
    "subjectWhere": null,
    "workspaceWhere": "t.module_key='association'",
    "subjectRedactions": {},
    "transforms": {},
    "reason": "Workspace configuration is outside a single-person slice."
  }
]

/** Parameters: workspace UUID and optional subject UUID. Suppression tuples stay in a temporary table. */
export function crmPrivacyDomainSql(entry:CrmPrivacyCoverageEntry,scope:CrmPrivacyScope):string {
  const fields=entry.columns.filter(c=>!entry.excludedColumns.includes(c)).flatMap(c=>[
    "'"+c+"'",scope==='contact' && Object.hasOwn(entry.subjectRedactions,c)?entry.subjectRedactions[c]!:entry.transforms[c] ?? 't.'+c,
  ])
  const where=scope==='contact'?entry.subjectWhere ?? 'false':entry.workspaceWhere
  return 'WITH privacy_args AS (SELECT $1::uuid workspace_id,$2::uuid subject_id),'
    +' projected AS (SELECT jsonb_build_object('+fields.join(',')+')::text AS payload FROM '+entry.domain+' t'
    +' WHERE '+(entry.workspacePredicate ?? 't.workspace_id=$1')+' AND ('+where+') ORDER BY '+entry.orderBy+')'
    +' SELECT CASE WHEN octet_length(payload)<=67108864 THEN payload ELSE NULL END AS payload,octet_length(payload) AS bytes FROM projected'
}
export function crmPrivacyClassification(entry:CrmPrivacyCoverageEntry,scope:CrmPrivacyScope):CrmPrivacyClassification {
  if(scope==='workspace' && entry.workspaceWhere==='false' || scope==='contact' && entry.subjectWhere===null)return 'excluded'
  return entry.excludedColumns.length || (scope==='contact' && Object.keys(entry.subjectRedactions).length)?'redacted':'included'
}

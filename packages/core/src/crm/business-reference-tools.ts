/**
 * Brian and Brain-MCP tools for business references. Each tool submits the
 * same typed command to the canonical CRM operations service as the UI and
 * REST adapters, or reads through the same permission-scoped read port.
 * Spec: docs/architecture/features/crm-commercial-operations.md
 *
 * [COMP:crm/business-reference-tools]
 */

import { z } from 'zod'
import type { Tool } from '@use-brian/agent-runtime/tools/types.js'
import type { CrmOperationsServicePort } from './operations-types.js'
import { commercialToolBuilders, Key, OperationId, PageFields, Uuid } from './commercial-tool-builders.js'
import {
  CrmBusinessReferenceValueSchema,
  CrmReferenceDefinitionInputSchema,
  CrmReferenceTargetKindSchema,
  type CrmReferenceReadPort,
} from './business-references.js'

export type CrmBusinessReferenceTools = {
  listCrmReferenceDefinitions: Tool
  previewCrmReference: Tool
  findCrmReference: Tool
  getCrmReferenceHistory: Tool
  assignCrmReference: Tool
  saveCrmReferenceDefinition: Tool
  replaceCrmReference: Tool
  retireCrmReference: Tool
  importCrmReferences: Tool
}

export function createCrmBusinessReferenceTools(options: {
  reads: CrmReferenceReadPort
  service: CrmOperationsServicePort
}): CrmBusinessReferenceTools {
  const { read, command } = commercialToolBuilders(options,
    'Business references require a workspace-scoped assistant or programmatic credential.')

  const listCrmReferenceDefinitions: Tool = read('listCrmReferenceDefinitions',
    'List the workspace business reference definitions (customer codes, engagement codes, document numbers): stable definitionKey, label, target kinds, assignment mode (native allocation, finance-entered or externally assigned), format segments, partition dimensions, categories and assignment event. Call this before assigning or searching by a code; never invent a definitionKey or a number.',
    z.object({ include_archived: z.boolean().default(false) }).strict(),
    (workspaceId, viewer, input) => options.reads.listDefinitions(workspaceId, viewer, { includeArchived: input.include_archived }))
  const previewCrmReference: Tool = read('previewCrmReference',
    'Explain how a reference definition formats a value for one record: the segment breakdown, which inputs it needs (business date, category, parent code) and a masked example such as INV-2026-######. A preview reserves nothing and never promises a specific next number. Never quote a preview as an assigned value.',
    z.object({
      definition_key: Key,
      target_kind: CrmReferenceTargetKindSchema.optional(),
      target_id: Uuid.optional(),
      business_date: z.string().trim().min(10).max(40).optional().describe('Explicit business date (YYYY-MM-DD or ISO instant). Ask the user; never assume today.'),
      category_key: Key.optional(),
    }).strict(),
    (workspaceId, viewer, input) => options.reads.preview(workspaceId, viewer, {
      definitionKey: input.definition_key, targetKind: input.target_kind, targetId: input.target_id,
      businessDate: input.business_date, categoryKey: input.category_key,
    }))
  const findCrmReference: Tool = read('findCrmReference',
    'Find the company or deal behind a business reference code (exact or prefix match), including former and retired codes, or list every code on one record by target_id. A former code resolves to the same stable record id. Only records visible in your current scope are returned. Follow nextCursor until it is null.',
    z.object({
      code: z.string().trim().min(1).max(128).optional(),
      match: z.enum(['exact', 'prefix']).default('exact'),
      target_id: Uuid.optional(),
      definition_key: Key.optional(),
      include_former: z.boolean().default(true),
      ...PageFields,
    }).strict().refine((value) => value.code !== undefined || value.target_id !== undefined, 'Supply code or target_id'),
    (workspaceId, viewer, input) => options.reads.lookup(workspaceId, viewer, {
      q: input.code, match: input.match, targetId: input.target_id, definitionKey: input.definition_key,
      includeFormer: input.include_former, cursor: input.cursor, limit: input.limit,
    }))
  const getCrmReferenceHistory: Tool = read('getCrmReferenceHistory',
    'Show one reference and its record\'s reference history: assignments, corrections with reasons, retirements and imports, with actor kinds and effective times.',
    z.object({ reference_id: Uuid }).strict(),
    async (workspaceId, viewer, input) => (await options.reads.history(workspaceId, viewer, input.reference_id))
      ?? { error: 'not_found', message: 'The reference is unavailable in your current scope.' })
  const assignCrmReference: Tool = command('assignCrmReference',
    'Assign a company or deal its business reference through the workspace definition. Native definitions allocate the next number in one database transaction; finance-entered or external definitions take value (and provider evidence for external). If the record already has a current reference in this definition it is returned unchanged. When the user requests a short company code, reuse an existing code first; otherwise suggest a short uppercase abbreviation, check it in the configured namespace and save only the user-accepted value under a manual company definition. A collision requires a different accepted code. Never recompute saved codes from renamed companies or invent an invoice number. Supply the explicit business_date and category_key the definition needs; never guess them. Reuse the same operation_id to retry an uncertain result.',
    z.object({
      operation_id: OperationId,
      definition_key: Key,
      target_kind: CrmReferenceTargetKindSchema,
      target_id: Uuid,
      business_date: z.string().trim().min(10).max(40).optional(),
      category_key: Key.optional(),
      value: CrmBusinessReferenceValueSchema.optional(),
      external_provider: Key.optional(),
      external_remote_id: z.string().trim().min(1).max(500).optional(),
    }).strict(),
    (input) => ({
      kind: 'assign_business_reference', operationId: input.operation_id, definitionKey: input.definition_key,
      target: { kind: input.target_kind, id: input.target_id }, businessDate: input.business_date, categoryKey: input.category_key,
      value: input.value,
      external: input.external_provider && input.external_remote_id ? { provider: input.external_provider, remoteId: input.external_remote_id } : undefined,
    }), false)
  const saveCrmReferenceDefinition: Tool = command('saveCrmReferenceDefinition',
    'Propose a business reference definition for an authorized operator to accept: stable key, namespace, target kinds, assignment mode, a declarative format (literal, parent, date part, category and padded counter segments only), partitions, categories, timezone, assignment event and change policy. Recommended new invoice setup: INV-<saved client company code>-<issue year>-001, using a parent segment naming the chosen company-code definition, yyyy and a width-3 counter starting at 1; partition only by business_year for one annual sequence across clients. Invoice definitions target only invoice, use assignmentEvent issue and immutable values. Short client codes use a manual company definition and a user-accepted abbreviation saved once. These are editable proposals, never automatic live configuration. Requires configure authority and the user\'s confirmation. Update an existing definition with its definition_id and expected_version. Once values exist, settings that would renumber or reinterpret them are refused. Never seed real seller numbering, tax or payment terms the user did not supply.',
    z.object({
      operation_id: OperationId,
      definition_id: Uuid.optional(),
      expected_version: z.number().int().min(1).optional(),
      definition: CrmReferenceDefinitionInputSchema,
    }).strict(),
    (input) => ({
      kind: 'save_reference_definition', operationId: input.operation_id, definitionId: input.definition_id,
      expectedVersion: input.expected_version, definition: input.definition,
    }), true)
  const replaceCrmReference: Tool = command('replaceCrmReference',
    'Correct a current reference under a correctable definition. The former value stays reserved and in history; a new value is allocated (native) or supplied. Requires configure authority, the reference expected_version, a reason and the user\'s confirmation.',
    z.object({
      operation_id: OperationId,
      reference_id: Uuid,
      expected_version: z.number().int().min(1),
      reason: z.string().trim().min(1).max(2000),
      value: CrmBusinessReferenceValueSchema.optional(),
      business_date: z.string().trim().min(10).max(40).optional(),
      category_key: Key.optional(),
    }).strict(),
    (input) => ({
      kind: 'replace_business_reference', operationId: input.operation_id, referenceId: input.reference_id,
      expectedVersion: input.expected_version, reason: input.reason, value: input.value,
      businessDate: input.business_date, categoryKey: input.category_key,
    }), true)
  const retireCrmReference: Tool = command('retireCrmReference',
    'Retire a current reference with a reason. The value stays reserved forever and is never reused. Requires configure authority, the expected_version and the user\'s confirmation.',
    z.object({
      operation_id: OperationId,
      reference_id: Uuid,
      expected_version: z.number().int().min(1),
      reason: z.string().trim().min(1).max(2000),
    }).strict(),
    (input) => ({
      kind: 'retire_business_reference', operationId: input.operation_id, referenceId: input.reference_id,
      expectedVersion: input.expected_version, reason: input.reason,
    }), true)
  const importCrmReferences: Tool = command('importCrmReferences',
    'Import an operator-reviewed registry of existing codes and partition counters for one definition, all or nothing. Conflicts (reserved values, duplicate rows, records already referenced, counters that would decrease) are returned for review and nothing is written. Never derive a counter from the textual maximum of historic codes; use the reviewed starting value. Requires configure authority and the user\'s confirmation.',
    z.object({
      operation_id: OperationId,
      definition_key: Key,
      rows: z.array(z.object({
        target_kind: CrmReferenceTargetKindSchema,
        target_id: Uuid,
        value: CrmBusinessReferenceValueSchema,
        status: z.enum(['active', 'retired']).default('active'),
        business_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        category_key: Key.optional(),
      }).strict()).max(1000).default([]),
      partition_counters: z.array(z.object({
        partition_key: z.string().trim().min(1).max(300),
        next_value: z.number().int().min(0).max(999_999_999_999),
      }).strict()).max(1000).default([]),
    }).strict(),
    (input) => ({
      kind: 'import_business_references', operationId: input.operation_id, definitionKey: input.definition_key,
      rows: input.rows.map((row) => ({ target: { kind: row.target_kind, id: row.target_id }, value: row.value, status: row.status,
        businessDate: row.business_date, categoryKey: row.category_key })),
      partitionCounters: input.partition_counters.map((counter) => ({ partitionKey: counter.partition_key, nextValue: counter.next_value })),
    }), true)

  return {
    listCrmReferenceDefinitions, previewCrmReference, findCrmReference, getCrmReferenceHistory,
    assignCrmReference, saveCrmReferenceDefinition, replaceCrmReference, retireCrmReference, importCrmReferences,
  }
}

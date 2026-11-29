/** Bounded DOCX/PPTX/XLSX worker: parse, canonicalize, preflight, admit media, then publish durable and live state. [COMP:api/office-generation] */
import { randomUUID } from 'node:crypto'
import { importOfficeDocument } from '@use-brian/core/office/docx/index.js'
import type { ExtractedOfficeResource, OfficeImportContext } from '@use-brian/core/office/package.js'
import type { OfficeFileBinding } from './file-binding.js'
import { importOfficePresentation } from '@use-brian/core/office/pptx/index.js'
import { importOfficeSpreadsheet } from '@use-brian/core/office/xlsx/index.js'
import type { OfficeArtifactSnapshot, OfficeImportDiagnostic } from '@use-brian/office-model'
import type { createOfficeGenerationStore } from '../db/office-generation.js'

type Store = ReturnType<typeof createOfficeGenerationStore>
export type OfficeImportWorkerDeps = {
  store: Store
  readSource(params: { userId: string; workspaceId: string; assistantId: string | null; fileId: string }): Promise<{ bytes: Uint8Array; binding: OfficeFileBinding }>
  publish(params: { job: NonNullable<Awaited<ReturnType<Store['claim']>>>; snapshot: OfficeArtifactSnapshot; resources: ExtractedOfficeResource[]; sourceBinding: OfficeFileBinding }): Promise<void>
  context(params: { userId: string; artifactId: string; templateVersionId: string | null }): Promise<OfficeImportContext>
  leaseMs?: number
}

export function createOfficeImportWorker(deps: OfficeImportWorkerDeps) {
  return async function runOne(userId: string): Promise<boolean> {
    const leaseToken = randomUUID()
    const job = await deps.store.claim({ userId, leaseToken, leaseMs: deps.leaseMs ?? 120_000, jobKinds: ['import'] })
    if (!job) return false
    let importDiagnostics: OfficeImportDiagnostic[] | undefined
    try {
      const brief = job.brief as { sourceFileId?: unknown; family?: unknown }
      if (typeof brief.sourceFileId !== 'string' || (brief.family !== 'document' && brief.family !== 'presentation' && brief.family !== 'spreadsheet')) throw new Error('invalid_import_brief')
      const [source, context] = await Promise.all([deps.readSource({ userId, workspaceId: job.workspaceId, assistantId: job.assistantId, fileId: brief.sourceFileId }), deps.context({ userId, artifactId: job.artifactId, templateVersionId: job.templateVersionId })])
      const result = brief.family === 'document' ? await importOfficeDocument(source.bytes, context) : brief.family === 'presentation' ? await importOfficePresentation(source.bytes, context) : await importOfficeSpreadsheet(source.bytes, context)
      if (!result.ok || !result.snapshot) {
        importDiagnostics = result.diagnostics.filter(item => item.severity === 'error').slice(0, 20).map(item => ({
          reason: item.code.startsWith('package.') ? 'invalid_file' : 'unsupported_content',
          ...(/^[A-Za-z0-9_./-]{1,200}$/.test(item.path) ? { part: item.path } : {}),
        }))
        throw new Error(result.diagnostics.map((item) => `${item.path}: ${item.message}`).join('; ') || 'office_import_failed')
      }
      await deps.store.appendEvent({ userId, jobId: job.id, workspaceId: job.workspaceId, code: 'office.job.import_parsed', values: { family: brief.family }, actorType: 'system', safeNarration: 'File read' })
      await deps.publish({ job, snapshot: result.snapshot, resources: result.resources, sourceBinding: source.binding })
      await deps.store.appendEvent({ userId, jobId: job.id, workspaceId: job.workspaceId, code: 'office.job.completed', values: { family: brief.family }, actorType: 'system', safeNarration: 'Import completed' })
      await deps.store.finish({ userId, jobId: job.id, leaseToken, status: 'completed', stage: 'completed' })
    } catch (cause) {
      await deps.store.appendEvent({ userId, jobId: job.id, workspaceId: job.workspaceId, code: 'office.job.failed', values: { code: 'import_failed' }, actorType: 'system', safeNarration: 'Import failed' })
      await deps.store.finish({ userId, jobId: job.id, leaseToken, status: 'failed', stage: 'failed', errorCode: 'import_failed', importDiagnostics, errorDetail: cause instanceof Error ? cause.message : String(cause) })
    }
    return true
  }
}

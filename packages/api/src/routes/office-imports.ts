/** Safe Office import job admission; parsing stays in the worker. [COMP:api/office-routes] */
import { Router } from 'express'
import { APP_LEVEL_ASSISTANT_ID } from '@use-brian/shared'
import { z } from 'zod'
import type { OfficeArtifactRow } from '../db/office-artifacts.js'
import type { OfficeGenerationJobRow } from '../db/office-generation.js'
import type { WorkspaceFile } from '@use-brian/core/workspace-files/types.js'
import { classifyOfficeOutput } from '../office/file-binding.js'

export type OfficeImportsRouteDeps = {
  available(): boolean
  listSources(params: { userId: string; workspaceId: string }): Promise<Array<Pick<WorkspaceFile, 'id' | 'name' | 'title' | 'mime' | 'sensitivity'>> | null>
  getJob(userId: string, jobId: string): Promise<OfficeGenerationJobRow | null>
  retryImport(userId: string, jobId: string): Promise<OfficeGenerationJobRow | null>
  getSource(params: { userId: string; workspaceId: string; fileId: string }): Promise<WorkspaceFile | null>
  createShell(params: { userId: string; workspaceId: string; family: 'document' | 'presentation' | 'spreadsheet'; title: string; templateVersionId: string | null; capabilityVersion: number; sensitivity: 'public' | 'internal' | 'confidential'; requiredCompartments: string[]; projectIds: string[] }): Promise<OfficeArtifactRow>
  deleteEmptyShell(userId: string, artifactId: string): Promise<boolean>
  createJob(params: { userId: string; workspaceId: string; artifactId: string; assistantId: string | null; jobKind: OfficeGenerationJobRow['jobKind']; brief: unknown; authorityProjection: unknown; templateVersionId?: string; idempotencyKey: string }): Promise<OfficeGenerationJobRow>
  wake?(userId: string): void
}

export function officeImportRoutes(deps: OfficeImportsRouteDeps): Router {
  const router = Router()
  router.get('/import-sources', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) return void res.status(401).json({ error: 'Unauthorized' })
    const workspaceId = z.string().uuid().safeParse(req.query.workspaceId)
    if (!workspaceId.success) return void res.status(400).json({ error: 'Invalid workspace' })
    if (!deps.available()) return void res.status(503).json({ error: 'office_import_unavailable' })
    const files = await deps.listSources({ userId, workspaceId: workspaceId.data })
    if (!files) return void res.status(404).json({ error: 'office_import_source_unavailable' })
    res.setHeader('Cache-Control', 'private, no-store')
    res.json({ files })
  })
  router.post('/imports/:jobId/retry', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) return void res.status(401).json({ error: 'Unauthorized' })
    const id = z.string().uuid().safeParse(req.params.jobId)
    if (!id.success) return void res.status(400).json({ error: 'Invalid Office import job' })
    if (!deps.available()) return void res.status(503).json({ error: 'office_import_unavailable' })
    const job = await deps.getJob(userId, id.data)
    if (!job || job.jobKind !== 'import' || job.initiatedByUserId !== userId) return void res.status(404).json({ error: 'office_import_source_unavailable' })
    const brief = job.brief as { sourceFileId?: unknown }
    const source = typeof brief.sourceFileId === 'string' ? await deps.getSource({ userId, workspaceId: job.workspaceId, fileId: brief.sourceFileId }) : null
    if (!source || source.workspaceId !== job.workspaceId || source.userId || source.assistantId) return void res.status(404).json({ error: 'office_import_source_unavailable' })
    if (job.status === 'completed' || job.status === 'queued' || job.status === 'running') {
      if (job.status === 'queued') deps.wake?.(userId)
      return void res.status(202).json({ artifactId: job.artifactId, jobId: job.id })
    }
    const retried = await deps.retryImport(userId, job.id)
    if (!retried) return void res.status(409).json({ error: 'office_import_retry_conflict' })
    deps.wake?.(userId)
    res.status(202).json({ artifactId: retried.artifactId, jobId: retried.id })
  })
  router.post('/imports', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) return void res.status(401).json({ error: 'Unauthorized' })
    const body = z.object({ workspaceId: z.string().uuid(), assistantId: z.string().uuid(), family: z.enum(['document','presentation','spreadsheet']), sourceFileId: z.string().uuid(), title: z.string().min(1).max(1_000), templateVersionId: z.string().uuid().nullable().optional(), sensitivity: z.enum(['public','internal','confidential']).default('internal'), idempotencyKey: z.string().min(8).max(255) }).strict().safeParse(req.body)
    if (!body.success) return void res.status(400).json({ error: 'Invalid Office import request', issues: body.error.issues })
    if (!deps.available()) return void res.status(503).json({ error: 'office_import_unavailable' })
    const source = await deps.getSource({ userId, workspaceId: body.data.workspaceId, fileId: body.data.sourceFileId })
    if (!source || source.workspaceId !== body.data.workspaceId) return void res.status(404).json({ error: 'office_import_source_unavailable' })
    // Do not promote temporary/private source bytes to shared Office/library assets.
    if (source.userId || source.assistantId) return void res.status(422).json({ error: 'office_private_import_source_unsupported' })
    const scope = classifyOfficeOutput({ sensitivity: body.data.sensitivity, compartments: [], projectIds: [] }, { sensitivity: source.sensitivity, compartments: source.compartments ?? [], projectIds: source.projectIds ?? [] })
    const artifact = await deps.createShell({ userId, workspaceId: body.data.workspaceId, family: body.data.family, title: body.data.title, templateVersionId: body.data.templateVersionId ?? null, capabilityVersion: 1, sensitivity: scope.sensitivity, requiredCompartments: scope.compartments, projectIds: scope.projectIds })
    let job: OfficeGenerationJobRow
    try {
      job = await deps.createJob({ userId, workspaceId: body.data.workspaceId, artifactId: artifact.id, assistantId: body.data.assistantId === APP_LEVEL_ASSISTANT_ID ? null : body.data.assistantId, jobKind: 'import', brief: { sourceFileId: body.data.sourceFileId, family: body.data.family, title: body.data.title }, authorityProjection: { ...scope, sourceHandles: [`file:${body.data.sourceFileId}`] }, ...(body.data.templateVersionId ? { templateVersionId: body.data.templateVersionId } : {}), idempotencyKey: body.data.idempotencyKey })
    } catch (cause) {
      await deps.deleteEmptyShell(userId, artifact.id)
      throw cause
    }
    if (job.artifactId !== artifact.id) {
      await deps.deleteEmptyShell(userId, artifact.id)
      const existing = job.brief as { sourceFileId?: unknown; family?: unknown; title?: unknown }
      const authority = job.authorityProjection as { sensitivity?: unknown }
      const ranks: Record<string, number> = { public: 0, internal: 1, confidential: 2 }
      if (job.jobKind !== 'import' || existing.sourceFileId !== body.data.sourceFileId || existing.family !== body.data.family || existing.title !== body.data.title
        || job.templateVersionId !== (body.data.templateVersionId ?? null) || ranks[body.data.sensitivity] > (ranks[String(authority.sensitivity)] ?? -1)) return void res.status(409).json({ error: 'office_import_idempotency_conflict' })
    }
    deps.wake?.(userId)
    res.status(202).json({ artifactId: job.artifactId, jobId: job.id })
  })
  return router
}

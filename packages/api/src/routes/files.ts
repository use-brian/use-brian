import { createAttachmentPdfRenderer, isGenericPdf } from '../files/attachment-pdf.js'
import { requiresNativeChatCreation } from '../session-kind.js'
import { createHash } from 'node:crypto'
import { Router, type Request, type Response, type NextFunction } from 'express'
import multer, { MulterError } from 'multer'
import { z } from 'zod'
import { getDefaultAssistant, getUserAssistant, findAssistantById, getWorkspacePrimaryAssistant } from '../db/users.js'
import { getWorkspaceFileById } from '../db/workspace-files.js'
import { isMediaMime, resolveRecordingForFile } from '../recordings/recording-for-file.js'
import { enqueueFileIngestJob, getFileIngestJob } from '../db/file-ingest-jobs-store.js'
import { createPersonalWebSession, findOrCreateSession, findSessionById } from '../db/sessions.js'
import {
  isStructuredDocument,
  documentMimeType,
  documentFormatFromMetadata,
  DOCUMENT_FORMATS,
} from '@use-brian/core/files/document-formats.js'
import { convertToPdfWithLibreOffice, LibreOfficeError } from '@use-brian/core/files/libreoffice.js'
import { parseFileContent, shouldInline } from '@use-brian/core/files/parsers.js'
import { PDF_CONFIRM_PAGE_THRESHOLD } from '@use-brian/core/files/pdf-distill.js'
import { probePdfPageCount } from '@use-brian/core/files/pdf-pages.js'
import type { FileStore } from '@use-brian/core/files/types.js'
import { FileIngestError } from '../files/ingest-error.js'
import { setFileIndexing } from '../files/artifact-index.js'
import { MAX_INGEST_PARSE_BYTES, type FileIngestor } from '../files/ingest-port.js'
import type { ArtifactPromoter } from '../files/artifact-promote.js'
import { resolveUser } from './route-helpers.js'
import { gateSessionRead } from './sessions.js'
import { PersonalChatAccessError } from '../workspace-access/policy.js'
import { ContextNotAvailableError, resolveTurnScopeSystem } from '../context-scope/resolve-turn-scope.js'
import { assertContextActivationReady } from '../context-scope/context-readiness.js'
import { getFileCachePreviewProjection } from '../db/file-store.js'
import { executeWithCurrentAuthority } from '../context-scope/authority-lease.js'
import {
  ChunkedUploadError,
  MAX_CHUNKED_UPLOAD_BYTES,
  type ChunkedFileUploadService,
} from '../files/chunked-upload.js'

/** Silent-path PDFs promote store-only above this (native inlineData stays the read path below). */
const PDF_STORE_ONLY_MIN_BYTES = 2 * 1024 * 1024

const MAX_CACHE_FILE_SIZE = 20 * 1024 * 1024 // 20 MiB — transient chat cache
const MAX_INGEST_FILE_SIZE = 30 * 1024 * 1024 // 30 MiB — 2 MiB below Cloud Run HTTP/1
const MAX_FILES_PER_REQUEST = 10
// Ingest does a model distill + a Pipeline B pass per file, synchronously, so
// the per-request fan-out is capped tighter than the plain cache upload. A
// background job queue is the documented scale follow-up (files.md).
const MAX_INGEST_FILES = 5

function memoryUpload(maxFileSize: number) {
  return multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: maxFileSize,
      files: MAX_FILES_PER_REQUEST,
    },
  })
}

const cacheUpload = memoryUpload(MAX_CACHE_FILE_SIZE)
const ingestUpload = memoryUpload(MAX_INGEST_FILE_SIZE)

// Multipart cannot carry JSON null: the literal "null" preserves the chat
// request's explicit company-wide selection rather than inheriting defaults.
const UploadContextId = z.preprocess(
  (value) => value === 'null' ? null : value,
  z.string().uuid().nullable().optional(),
)
const UploadSessionFields = z.object({
  sessionId: z.string().min(1).optional(),
  assistantId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  channelId: z.string().min(1).optional(),
  appOrigin: z.string().optional(),
  contextGroupId: UploadContextId,
  contextProjectId: UploadContextId,
})
const UPLOAD_ORIGINS = new Set(['brain', 'studio', 'workflow', 'doc', 'chat', 'approvals', 'knowledge-base'])

/**
 * Multipart upload allowlist — shared between the transient chat-attachment
 * upload (`/api/files`) and the durable doc-block upload
 * (`packages/api/src/routes/doc-files.ts`). Exported so the two stay in
 * lockstep; widening one without the other is the bug.
 */
export const ALLOWED_MIME_PREFIXES = [
  'text/',
  'image/',
  // Voice-note uploads from the web recorder. Transcription happens
  // just-in-time in `chat.ts` (see docs/architecture/media/transcription.md).
  'audio/',
  'application/json',
]

export function isAllowedMime(mime: string, fileName?: string): boolean {
  const normalized = mime.toLowerCase().split(';', 1)[0]!.trim()
  return (
    fileName?.toLowerCase().endsWith('.excalidrawlib') ||
    ALLOWED_MIME_PREFIXES.some((prefix) => normalized.startsWith(prefix)) ||
    isStructuredDocument(normalized, fileName)
  )
}

/** The tag identifies the exact response bytes, including converted previews. */
export function setMediaReadHeaders(res: Response, bytes: Uint8Array, validForMs: number): void {
  res.setHeader('ETag', `"sha256-${createHash('sha256').update(bytes).digest('hex')}"`)
  res.setHeader('X-Brian-Media-Valid-For-Ms', String(Math.min(30_000, validForMs)))
  res.append('Access-Control-Expose-Headers', 'X-Brian-Media-Valid-For-Ms, ETag')
}

/**
 * File upload routes.
 *
 * POST /api/files/upload (multipart, field "files")
 *   - Body field "sessionId" (optional). If absent, file is cached against
 *     a fresh session that the chat endpoint will adopt later.
 *   - Optional assistantId/workspaceId select the assistant; channelId is a
 *     stable fresh-pane key. appOrigin and contextGroupId/contextProjectId
 *     are persisted on creation. Existing sessionId must be readable.
 *   - Returns: { sessionId, files: [{ id, fileName, mimeType, sizeBytes, summary }] }
 *
 * POST /api/files/ingest (multipart, field "files")
 *   - Body field "workspaceId" (required). The authenticated user must be a
 *     member; the workspace primary is the assistant the write binds to.
 *   - Stores each file's raw bytes in workspace_files AND decomposes its
 *     content into the brain (Pipeline B). Returns per-file results. Present
 *     only when a blob client is configured (`ingestor` passed). See
 *     docs/architecture/features/files.md → "Direct ingest".
 *
 * POST /api/files/store (multipart, field "files")
 *   - Same durable byte write and membership gate as `/ingest`, but does not
 *     parse, distill, index, create an Episode, or run Pipeline B. Used when a
 *     user is staging context before deciding what Brian should do with it.
 *
 * `ingestor` is null on a files-less deploy; the ingest route then 503s.
 */
export function fileRoutes(
  fileStore: FileStore,
  ingestor?: FileIngestor | null,
  /**
   * Silent large-upload promotion (large-content-artifacts §Phase 2.3): a
   * text-extractable file over the inline threshold (or a big PDF, store-only)
   * is ALSO written to workspace_files + chunked into file_segments, and the
   * cache row carries the artifact link so the chat seam renders a manifest.
   * Absent (files-less deploy) -> cache-only, exactly the legacy behavior.
   */
  artifactPromoter?: ArtifactPromoter | null,
  /** Reserved positional argument; preview reads no longer accept capabilities. */
  _previewSecret?: string | null,
  /** Large durable-file lane. Metadata crosses the API; exact parts do not. */
  chunkedUploads?: ChunkedFileUploadService | null,
  /**
   * Office→PDF converter seam for `/:id/preview-pdf` — tests inject a fake so
   * no LibreOffice spawn happens; production uses the ONE LibreOffice runner
   * (`@use-brian/core` `convertToPdfWithLibreOffice`), never a second renderer.
   */
  convertPdf: (bytes: Uint8Array, opts: { inputName: string; tempPrefix?: string }) => Promise<Uint8Array> = convertToPdfWithLibreOffice,
  readPreview: typeof getFileCachePreviewProjection = getFileCachePreviewProjection,
): Router {
  const router = Router()
  const renderPdf = createAttachmentPdfRenderer(convertPdf)

  router.post('/upload', cacheUpload.array('files', MAX_FILES_PER_REQUEST), async (req, res) => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? []

    if (files.length === 0) {
      res.status(400).json({ error: 'No files provided' })
      return
    }

    try {
      // Resolve user
      const jwtUserId = (req as { userId?: string }).userId
      const user = await resolveUser(jwtUserId)
      if (!user) { res.status(401).json({ error: 'User not found' }); return }

      const parsed = UploadSessionFields.safeParse(req.body ?? {})
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid upload session fields' })
        return
      }
      const fields = parsed.data
      let session
      if (fields.sessionId) {
        session = await findSessionById(fields.sessionId)
        if (!session) {
          res.status(404).json({ error: 'Session not found' })
          return
        }
        const denied = await gateSessionRead(user.id, session)
        if (denied) {
          res.status(denied.status).json({ error: denied.error })
          return
        }
      }

      // Legacy existing-session callers need not select an assistant again.
      const assistant = fields.assistantId
        ? await getUserAssistant(user.id, fields.assistantId)
        : fields.workspaceId
          ? await getWorkspacePrimaryAssistant(user.id, fields.workspaceId)
          : session
            ? await findAssistantById(session.assistantId)
            : await getDefaultAssistant(user.id)
      if (!assistant) {
        res.status(fields.assistantId || fields.workspaceId || session ? 404 : 500)
          .json({ error: 'No assistant found' })
        return
      }
      if (fields.workspaceId && assistant.workspaceId !== fields.workspaceId) {
        res.status(400).json({ error: 'assistant_workspace_mismatch' })
        return
      }
      if (session && session.assistantId !== assistant.id) {
        res.status(400).json({ error: 'session_assistant_mismatch' })
        return
      }

      const requestedContext = fields.contextGroupId !== undefined || fields.contextProjectId !== undefined
      if (requestedContext) {
        try {
          if (fields.contextGroupId || fields.contextProjectId) {
            if (!assistant.workspaceId) throw new ContextNotAvailableError('workspace', 'not_found')
            await assertContextActivationReady(assistant.workspaceId)
          }
          await resolveTurnScopeSystem({
            userId: user.id,
            assistant,
            workspaceId: assistant.workspaceId,
            session: {
              contextGroupId: fields.contextGroupId ?? null,
              contextProjectId: fields.contextProjectId ?? null,
            },
          })
        } catch (error) {
          const { code, failedChecks } = error as { code?: string; failedChecks?: string[] }
          res.status(code === 'context_activation_blocked' ? 409 : 403).json({
            code: code ?? 'context_not_available',
            error: code === 'context_activation_blocked'
              ? 'Scoped context is not ready to activate.'
              : 'That Team or Project context is not available.',
            ...(failedChecks ? { failedChecks } : {}),
          })
          return
        }
      }
      if (!session) {
        // Atomic upsert: retries and multiple attachments from a fresh pane
        // bind to the same session, which the client adopts for its first turn.
        const appOrigin = fields.appOrigin && UPLOAD_ORIGINS.has(fields.appOrigin) ? fields.appOrigin : null
        const nativeChat = requiresNativeChatCreation(appOrigin)
        if (nativeChat && (!req.userId || !req.authSessionId || req.authVersion === undefined)) {
          res.status(401).json({ error: 'Sign in to attach files to a personal chat.', code: 'personal_session_auth_required' })
          return
        }
        const createSession = nativeChat
          ? (params: Parameters<typeof findOrCreateSession>[0]) => createPersonalWebSession(
            { ...params, workspaceId: assistant.workspaceId },
            { actorUserId: req.userId!, authSessionId: req.authSessionId!, authVersion: req.authVersion! },
          )
          : findOrCreateSession
        session = await createSession({
          assistantId: assistant.id,
          userId: user.id,
          channelType: 'web',
          channelId: fields.channelId ?? crypto.randomUUID(),
          appOrigin,
          ...(fields.contextGroupId !== undefined ? { contextGroupId: fields.contextGroupId } : {}),
          ...(fields.contextProjectId !== undefined ? { contextProjectId: fields.contextProjectId } : {}),
        })
      }
      // An upsert may return an existing binding; never silently re-scope it.
      if ((fields.contextGroupId !== undefined && fields.contextGroupId !== session.contextGroupId)
        || (fields.contextProjectId !== undefined && fields.contextProjectId !== session.contextProjectId)) {
        res.status(409).json({ error: 'context_locked' })
        return
      }

      // User-private cache partition, also used by durable artifact promotion.
      const fileWorkspaceId = assistant.workspaceId ?? null

      // Parse + cache each file
      const results = []
      for (const file of files) {
        // multer/busboy decodes the multipart filename header as latin1, so a
        // UTF-8 name (e.g. the narrow no-break space macOS puts in
        // "3.46.35 PM.png") arrives mojibaked ("3.46.35â€¯PM.png"). Re-decode
        // latin1→UTF-8 to recover it; a no-op for pure-ASCII names.
        const fileName = Buffer.from(file.originalname, 'latin1').toString('utf8')

        if (!isAllowedMime(file.mimetype, fileName)) {
          results.push({
            error: `Unsupported file type: ${file.mimetype}`,
            fileName,
          })
          continue
        }

        try {
          const { text, summary, mediaMimeType, detectedFormat } = await parseFileContent(
            file.buffer,
            file.mimetype,
            fileName,
          )

          // Inline-media MIME types are stored as data URLs so the raw bytes
          // are available later (images + PDFs → Gemini inline_data; audio →
          // decoded and transcribed in `chat.ts` before Gemini sees it).
          // Text-extractable files store the parsed text.
          const isInlineMedia = mediaMimeType !== undefined
          const effectiveMimeType =
            mediaMimeType ?? (detectedFormat ? documentMimeType(detectedFormat) : file.mimetype)
          const content = isInlineMedia
            ? `data:${effectiveMimeType};base64,${file.buffer.toString('base64')}`
            : text

          // A structured document (docx/pptx/xlsx/csv/…) keeps its ORIGINAL
          // bytes beside the parsed text (migration 487) so `/:id/preview-pdf`
          // can render it later. Deliberately cache-side (7-day TTL) rather
          // than promoted: durable promotion would put every attachment on the
          // workspace storage quota and into brain file listings. `content`
          // stays the parsed text, so the chat `isTextLike` inline branch is
          // untouched.
          const keepOriginalBytes = !isInlineMedia && detectedFormat !== undefined

          const cached = await fileStore.cache({
            sessionId: session.id,
            fileName,
            mimeType: effectiveMimeType,
            content,
            summary,
            sizeBytes: file.size,
            workspaceId: fileWorkspaceId,
            userId: user.id,
            sensitivity: 'internal',
            ...(keepOriginalBytes
              ? { originalContent: `data:${effectiveMimeType};base64,${file.buffer.toString('base64')}` }
              : {}),
          })

          // ── Silent artifact promotion (large-content-artifacts §Phase 2.3) ──
          // Text-extractable + over the inline threshold → durable artifact +
          // segments (retrieval outlives the 7-day cache). Big PDFs promote
          // store-only (chunking a PDF needs a model distill — explicit-ingest
          // territory). Never fails the upload: null → cache-only fallback.
          let artifact: { fileId: string; path: string; indexing: string } | null = null
          const isPdf = effectiveMimeType === 'application/pdf'
          const promotable =
            artifactPromoter &&
            fileWorkspaceId &&
            ((!isInlineMedia && !shouldInline(text)) || (isPdf && file.size > PDF_STORE_ONLY_MIN_BYTES))
          if (promotable) {
            const promoted = await artifactPromoter!({
              fileName,
              mime: file.mimetype,
              bytes: file.buffer,
              parsedText: isPdf ? '' : text,
              summary,
              workspaceId: fileWorkspaceId!,
              actingUserId: user.id,
              assistantId: session.assistantId ?? null,
              storeOnly: isPdf,
            })
            if (promoted) {
              artifact = { fileId: promoted.fileId, path: promoted.path, indexing: promoted.status }
              if (fileStore.linkArtifact) {
                await fileStore
                  .linkArtifact(cached.id, promoted.fileId, promoted.segmentCount)
                  .catch((err) => console.error('[files/upload] artifact link failed:', err))
              }
            }
          }

          // Cheap pre-flight probe (parses structure; no render, no model
          // call) so the client can confirm before a big document is read.
          // See docs/architecture/engine/preflight-confirmation.md — the
          // probe must never be the expensive work it gates.
          const pdfPageCount = isPdf ? await probePdfPageCount(file.buffer) : null

          results.push({
            id: cached.id,
            fileName: cached.fileName,
            mimeType: cached.mimeType,
            sizeBytes: cached.sizeBytes,
            summary,
            inline: shouldInline(text),
            artifact,
            ...(pdfPageCount !== null ? { pdfPageCount } : {}),
            ...(pdfPageCount !== null && pdfPageCount > PDF_CONFIRM_PAGE_THRESHOLD
              ? { needsReadConfirm: true }
              : {}),
            // Send back the parsed text preview so the chat endpoint can inline it
            // without re-fetching (saves a round-trip)
            preview: text.slice(0, 200),
          })
        } catch (err) {
          console.error('File parse failed:', err)
          results.push({
            error: `Failed to parse ${fileName}: ${(err as Error).message}`,
            fileName,
          })
        }
      }

      res.json({
        sessionId: session.id,
        files: results,
      })
    } catch (err) {
      if (err instanceof PersonalChatAccessError) {
        res.status(err.status).json({ code: err.refusalCode, error: err.userMessage })
        return
      }
      console.error('File upload error:', err)
      res.status(500).json({ error: 'Failed to upload files' })
    }
  })

  const handleDurableUpload = async (
    req: Request,
    res: Response,
    processFile: boolean,
  ) => {
    if (!ingestor) {
      res.status(503).json({ error: 'Durable file storage is not available on this deployment.' })
      return
    }
    const files = (req.files as Express.Multer.File[] | undefined) ?? []
    if (files.length === 0) {
      res.status(400).json({ error: 'No files provided' })
      return
    }
    if (files.length > MAX_INGEST_FILES) {
      res.status(400).json({
        error: `Too many files: durable ${processFile ? 'ingest' : 'storage'} accepts at most ${MAX_INGEST_FILES} per request.`,
      })
      return
    }

    const userId = (req as { userId?: string }).userId
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    const workspaceId = typeof req.body?.workspaceId === 'string' ? req.body.workspaceId : null
    if (!workspaceId) {
      res.status(400).json({ error: 'workspaceId is required' })
      return
    }

    // One query gives both the membership gate (404 hides existence) and the
    // assistant the ingest binds to (the workspace primary, with its clearance
    // + compartments). Mirrors the chat route's workspace-aware routing.
    const assistant = await getWorkspacePrimaryAssistant(userId, workspaceId)
    if (!assistant || !assistant.workspaceId) {
      res.status(404).json({ error: 'Not found' })
      return
    }

    const ctx = {
      workspaceId: assistant.workspaceId,
      userId,
      assistantId: assistant.id,
      assistantKind: assistant.kind,
      clearance: assistant.clearance,
      compartments: assistant.compartments,
    }

    // Sequential keeps multipart writes bounded. Both lanes now exit after the
    // byte write: /store stops there, /ingest hands parse/chunk/decompose to
    // the file_ingest_jobs worker rather than running it on the request thread.
    const results = []
    for (const file of files) {
      // Recover a UTF-8 filename mojibaked by multer's latin1 decode (see /upload).
      const fileName = Buffer.from(file.originalname, 'latin1').toString('utf8')
      if (!isAllowedMime(file.mimetype, fileName)) {
        results.push({ fileName, ok: false, error: `Unsupported file type: ${file.mimetype}` })
        continue
      }
      try {
        // `process: false` on BOTH lanes. Semantic work is never inline here —
        // see the route doc on POST /ingest for why the request may not wait.
        const r = await ingestor({
          fileName,
          mime: file.mimetype,
          bytes: file.buffer,
          process: false,
        }, ctx)
        if (!processFile) {
          results.push({
            fileName,
            ok: true,
            fileId: r.fileId,
            path: r.path,
            sizeBytes: r.sizeBytes,
            status: 'stored' as const,
            distilled: r.distilled,
            decomposed: r.decomposed,
            counts: r.counts,
          })
          continue
        }
        // Reusing an already analyzed upload must not extract duplicate memories.
        // Deliberate re-analysis remains the confirmed /:fileId/ingest command.
        if (r.alreadyIngested) {
          results.push({ ...r, ok: true, status: 'stored' as const, alreadyIngested: true })
          continue
        }
        // Explicit ingest: the user asked for this file to be interpreted, so
        // the job carries `mode: 'explicit'` and the worker may distill a
        // PDF/image for it (migration 404).
        const { enqueued, jobId } = await enqueueFileIngestJob({
          fileId: r.fileId,
          workspaceId: ctx.workspaceId,
          actingUserId: ctx.userId,
          assistantId: ctx.assistantId,
          sourceLabel: fileName,
          mode: 'explicit',
          onlyIfUnprocessed: true,
        })
        results.push({
          fileName,
          ok: true,
          fileId: r.fileId,
          path: r.path,
          sizeBytes: r.sizeBytes,
          // `enqueued: false` means a job for this file is already in flight —
          // the work is happening either way, so this is not a failure.
          status: 'queued' as const,
          jobId,
          ...(enqueued ? {} : { alreadyQueued: true }),
        })
      } catch (err) {
        const message =
          err instanceof FileIngestError && err.kind === 'quota_exceeded'
            ? 'Workspace storage quota exceeded.'
            : err instanceof FileIngestError && err.kind === 'conflict'
              ? 'A file with that name is already in your brain.'
              : `Failed to ${processFile ? 'ingest' : 'store'} ${fileName}: ${(err as Error).message}`
        console.error(`File ${processFile ? 'ingest' : 'storage'} error:`, err)
        results.push({ fileName, ok: false, error: message })
      }
    }

    res.json({ files: results })
  }

  /**
   * POST /api/files/store — store raw bytes only.
   *
   * This is the reversible staging boundary for chat/room context. It returns
   * durable ids but deliberately performs no semantic work.
   */
  router.post('/store', ingestUpload.array('files', MAX_FILES_PER_REQUEST), async (req, res) => {
    await handleDurableUpload(req, res, false)
  })

  const ChunkedStartBody = z.object({
    workspaceId: z.string().min(1),
    fileName: z.string().min(1).max(1024),
    mime: z.string().min(1).max(255),
    sizeBytes: z.number().int().positive().max(MAX_CHUNKED_UPLOAD_BYTES),
  })
  const ChunkedWorkspaceBody = z.object({ workspaceId: z.string().min(1) })

  async function chunkedContext(req: Request, res: Response, workspaceId: string) {
    const userId = (req as { userId?: string }).userId
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' })
      return null
    }
    const assistant = await getWorkspacePrimaryAssistant(userId, workspaceId)
    if (!assistant || !assistant.workspaceId) {
      res.status(404).json({ error: 'Not found' })
      return null
    }
    return {
      workspaceId: assistant.workspaceId,
      userId,
      assistantId: assistant.id,
      assistantKind: assistant.kind,
      clearance: assistant.clearance,
      compartments: assistant.compartments,
    }
  }

  function sendChunkedError(res: Response, err: unknown): void {
    if (!(err instanceof ChunkedUploadError)) {
      console.error('[files/chunked-upload] unexpected error:', err)
      res.status(500).json({ error: 'upload_failed', detail: 'Could not upload this file.' })
      return
    }
    const status =
      err.kind === 'invalid' ? 400
        : err.kind === 'too_large' || err.kind === 'quota_exceeded' ? 413
          : err.kind === 'not_found' ? 404
            : err.kind === 'expired' ? 410
              : 409
    res.status(status).json({ error: err.kind, detail: err.message })
  }

  /** Start a 24-hour direct-to-storage upload and mint exact-part PUT URLs. */
  router.post('/uploads/start', async (req, res) => {
    if (!chunkedUploads) {
      res.status(503).json({ error: 'file_storage_unavailable' })
      return
    }
    const parsed = ChunkedStartBody.safeParse(req.body)
    if (!parsed.success) {
      const tooLarge = typeof req.body?.sizeBytes === 'number' && req.body.sizeBytes > MAX_CHUNKED_UPLOAD_BYTES
      res.status(tooLarge ? 413 : 400).json({
        error: tooLarge ? 'too_large' : 'invalid_upload',
        detail: tooLarge ? `Each file must be ${MAX_CHUNKED_UPLOAD_BYTES / (1024 * 1024 * 1024)} GiB or smaller.` : 'Invalid upload metadata.',
      })
      return
    }
    if (!isAllowedMime(parsed.data.mime, parsed.data.fileName)) {
      res.status(400).json({ error: 'unsupported_file_type', detail: `Unsupported file type: ${parsed.data.mime}` })
      return
    }
    const ctx = await chunkedContext(req, res, parsed.data.workspaceId)
    if (!ctx) return
    try {
      res.status(201).json(await chunkedUploads.start(ctx, parsed.data))
    } catch (err) {
      sendChunkedError(res, err)
    }
  })

  /** Verify exact parts, stream-assemble the final object, and commit its row. */
  router.post('/uploads/:uploadId/complete', async (req, res) => {
    if (!chunkedUploads) {
      res.status(503).json({ error: 'file_storage_unavailable' })
      return
    }
    const parsed = ChunkedWorkspaceBody.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_upload', detail: 'workspaceId is required.' })
      return
    }
    const ctx = await chunkedContext(req, res, parsed.data.workspaceId)
    if (!ctx) return
    try {
      const file = await chunkedUploads.complete(ctx, req.params.uploadId)
      res.json({
        fileName: file.name,
        ok: true,
        fileId: file.id,
        path: file.path,
        sizeBytes: file.sizeBytes,
        distilled: false,
        decomposed: false,
        counts: { entities: 0, edges: 0, memories: 0, tasks: 0 },
      })
    } catch (err) {
      sendChunkedError(res, err)
    }
  })

  /** Abort an incomplete upload and delete any staged part objects. */
  router.delete('/uploads/:uploadId', async (req, res) => {
    if (!chunkedUploads) {
      res.status(503).json({ error: 'file_storage_unavailable' })
      return
    }
    const parsed = ChunkedWorkspaceBody.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_upload', detail: 'workspaceId is required.' })
      return
    }
    const ctx = await chunkedContext(req, res, parsed.data.workspaceId)
    if (!ctx) return
    try {
      await chunkedUploads.abort(ctx, req.params.uploadId)
      res.status(204).end()
    } catch (err) {
      sendChunkedError(res, err)
    }
  })

  /**
   * POST /api/files/ingest — store raw bytes, then QUEUE the brain ingest.
   *
   * Multipart field "files"; body field "workspaceId" (required). Deterministic
   * (no chat turn): each file's bytes land in workspace_files synchronously and
   * a `file_ingest_jobs` row carries parse -> chunk -> Pipeline B to the worker.
   * Per-file results carry `status: 'queued'` + `jobId`; poll
   * `GET /api/files/ingest-jobs/:jobId` for the outcome.
   *
   * WHY THIS IS NOT SYNCHRONOUS. It used to be, and the request took as long as
   * decomposition did: a 4 MB HTML document billed 47 extraction windows and
   * held the connection 185 s. `api.usebrian.ai` is fronted by Cloudflare, whose
   * origin-response timeout is 100 s, so the browser got a 524 while Cloud Run
   * ran happily to completion and logged 200. The user saw "Failed" for files
   * that were fully ingested, retried, and hit the path-UNIQUE conflict — the
   * worst available shape, because the recovery action was the one that could
   * not work. Semantic work is unbounded by nature; an HTTP request behind a
   * CDN is not. Keep the two apart: anything model-priced belongs on the queue.
   */
  router.post('/ingest', ingestUpload.array('files', MAX_FILES_PER_REQUEST), async (req, res) => {
    await handleDurableUpload(req, res, true)
  })

  /**
   * GET /api/files/ingest-jobs/:jobId — poll one queued ingest.
   *
   * The completion signal for POST /ingest: the upload answers `queued`, the UI
   * polls here until `done` / `failed` rather than guessing. Membership-gated
   * through the job's own workspace (404 hides existence), so a bare job id from
   * another workspace reveals nothing.
   */
  router.get('/ingest-jobs/:jobId', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    const job = await getFileIngestJob(req.params.jobId)
    if (!job) {
      res.status(404).json({ error: 'Not found' })
      return
    }
    const assistant = await getWorkspacePrimaryAssistant(userId, job.workspaceId)
    if (!assistant || !assistant.workspaceId) {
      res.status(404).json({ error: 'Not found' })
      return
    }
    res.json({
      jobId: job.id,
      fileId: job.fileId,
      status: job.status,
      ...(job.status === 'failed' && job.lastError ? { error: job.lastError } : {}),
    })
  })

  /**
   * POST /api/files/:fileId/ingest — deterministic (re-)ingestion of a file
   * ALREADY stored in workspace_files (file-artifacts.md §"Re-ingest").
   * Enqueues the same parse → chunk → Pipeline B routine the async worker runs
   * for every boundary, so coverage, provenance, metering, and failure
   * surfacing match a fresh ingest. Body: { workspaceId, confirm? }.
   *
   * Double-ingestion guard: a file that already produced an episode
   * (source_episode_id set) answers 409 { requiresConfirmation: true, … }
   * until the caller re-sends with confirm: true — re-ingesting spends model
   * credits and can duplicate extracted memories, so it is never silent. An
   * in-flight job answers 409 { error: 'ingest_in_flight' } (queue-level
   * idempotency; nothing new was started).
   */
  router.post('/:fileId/ingest', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    const body = (req.body ?? {}) as { workspaceId?: string; confirm?: boolean }
    if (!body.workspaceId || typeof body.workspaceId !== 'string') {
      res.status(400).json({ error: 'workspaceId is required' })
      return
    }

    // Same gate + actor as POST /ingest: membership via the workspace primary
    // (404 hides existence), which is also the assistant the episode binds to.
    const assistant = await getWorkspacePrimaryAssistant(userId, body.workspaceId)
    if (!assistant || !assistant.workspaceId) {
      res.status(404).json({ error: 'Not found' })
      return
    }

    const file = await getWorkspaceFileById(
      {
        workspaceId: assistant.workspaceId,
        userId,
        assistantId: assistant.id,
        assistantKind: assistant.kind,
        clearance: assistant.clearance,
        compartments: assistant.compartments,
      },
      req.params.fileId,
    )
    if (!file) {
      res.status(404).json({ error: 'Not found' })
      return
    }
    if (isMediaMime(file.mime)) {
      // Still refused here — media is transcribed, not parsed — but the answer
      // now names the lane that CAN do it. A client that reaches this without
      // checking the mime first can follow `handoff` rather than dead-ending on
      // a red line, which is exactly what the brain drawer used to do.
      res.status(400).json({
        error: 'media_owned_by_recordings',
        handoff: { kind: 'recording', route: `/api/files/${file.id}/recording` },
        detail:
          'Audio and video are transcribed through the recording pipeline, not file ingest. ' +
          `Resolve the recording with POST /api/files/${file.id}/recording, then run the ` +
          'recording estimate → confirm → process flow.',
      })
      return
    }

    // Stored is not the same as analyzed: past the parse ceiling the worker
    // would load the whole file into memory and take the process down, so the
    // answer is an honest `stored_only`, never a job. The worker guards too.
    if (file.sizeBytes > MAX_INGEST_PARSE_BYTES) {
      await setFileIndexing(file.id, {
        status: 'skipped',
        reason: 'too_large_to_parse',
        indexedAt: new Date().toISOString(),
      })
      res.status(200).json({
        fileId: file.id,
        status: 'stored_only',
        reason: 'too_large_to_parse',
        sizeBytes: file.sizeBytes,
        maxParseBytes: MAX_INGEST_PARSE_BYTES,
        detail:
          `This file is stored in the workspace but too large to analyze (${Math.round(file.sizeBytes / (1024 * 1024))} MB; ` +
          `files up to ${MAX_INGEST_PARSE_BYTES / (1024 * 1024)} MB are decomposed into the brain).`,
      })
      return
    }

    if (file.sourceEpisodeId && body.confirm !== true) {
      res.status(409).json({
        requiresConfirmation: true,
        reason: 'already_ingested',
        fileId: file.id,
        fileName: file.name,
        sizeBytes: file.sizeBytes,
        detail:
          'This file was already ingested. Re-ingesting runs knowledge extraction again (model cost) and may duplicate extracted memories. Re-send with confirm: true to proceed.',
      })
      return
    }

    const { enqueued, jobId } = await enqueueFileIngestJob({
      fileId: file.id,
      workspaceId: assistant.workspaceId,
      actingUserId: userId,
      assistantId: assistant.id,
      sourceLabel: file.sourceEpisodeId ? 'reingest' : 'upload',
      // User-initiated, so the worker may distill a PDF/image for it — the same
      // coverage a fresh POST /ingest gets (migration 404).
      mode: 'explicit',
    })
    if (!enqueued) {
      res.status(409).json({ error: 'ingest_in_flight', detail: 'An ingest for this file is already running.' })
      return
    }
    res.status(202).json({ fileId: file.id, status: 'queued', jobId })
  })

  /**
   * POST /api/files/:fileId/recording — the media half of "Re-ingest to brain".
   *
   * Answers WHICH recording owns this stored audio/video, adopting one when the
   * file has never had a recording. Body: { workspaceId }. Answers
   * `200 { recordingId, adopted, alreadyProcessed }` - the last so the caller's
   * single confirmation can carry the duplicate-memory warning alongside the
   * cost, instead of discovering it as a 409 after the user already agreed.
   *
   * This route starts nothing and spends nothing: it neither probes the audio
   * nor enqueues a job. The caller continues through the ordinary recording
   * flow — `POST /api/recordings/:id/estimate` for the server-authoritative
   * duration and surcharge, the cost + blueprint confirmation, then
   * `POST /api/recordings/:id/process`. Keeping the enqueue out of here is what
   * preserves the pre-flight-confirmation invariant: a click that resolves a
   * recording must not also be a click that buys a transcription.
   *
   * Same gate and actor as `/:fileId/ingest`, so an invisible file 404s
   * identically. Non-media is refused (`not_media`) rather than adopted — a PDF
   * has no audio to transcribe and belongs on the ingest lane next door.
   *
   * Spec: docs/architecture/brain/file-artifacts.md → "Re-ingest", and
   * docs/architecture/media/transcription.md → "Re-processing".
   */
  router.post('/:fileId/recording', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    const body = (req.body ?? {}) as { workspaceId?: string }
    if (!body.workspaceId || typeof body.workspaceId !== 'string') {
      res.status(400).json({ error: 'workspaceId is required' })
      return
    }

    const assistant = await getWorkspacePrimaryAssistant(userId, body.workspaceId)
    if (!assistant || !assistant.workspaceId) {
      res.status(404).json({ error: 'Not found' })
      return
    }
    const file = await getWorkspaceFileById(
      {
        workspaceId: assistant.workspaceId,
        userId,
        assistantId: assistant.id,
        assistantKind: assistant.kind,
        clearance: assistant.clearance,
        compartments: assistant.compartments,
      },
      req.params.fileId,
    )
    if (!file) {
      res.status(404).json({ error: 'Not found' })
      return
    }
    if (!isMediaMime(file.mime)) {
      res.status(400).json({
        error: 'not_media',
        detail: 'Only audio and video files are handled by the recording pipeline.',
      })
      return
    }

    const resolved = await resolveRecordingForFile(file, userId)
    if (resolved.status === 'refused') {
      res.status(409).json({
        error: 'compartmented_media',
        detail:
          'This file is restricted to a compartment, and recordings do not carry compartments yet, ' +
          'so transcribing it here would widen who can read it.',
      })
      return
    }
    res.json({
      recordingId: resolved.recordingId,
      adopted: resolved.adopted,
      alreadyProcessed: resolved.alreadyProcessed,
    })
  })

  // Retained signed/bare URLs never authorize a read. Every representation
  // goes through the same app-role source projection and post-conversion check.
  const PreviewQuery = z.object({ workspaceId: z.string().min(1) })
  for (const representation of ['preview', 'preview-pdf', 'preview-url'] as const) {
    router.get(`/:id/${representation}`, async (req, res) => {
      res.setHeader('Cache-Control', 'private, no-store')
      const userId = req.userId
      if (!userId) { res.status(401).json({error:'Unauthorized'}); return }
      const parsed = PreviewQuery.safeParse(req.query)
      if (!parsed.success) { res.status(400).json({error:'workspaceId is required'}); return }
      const ctx = {workspaceId:parsed.data.workspaceId,userId,assistantId:userId,assistantKind:'standard' as const}
      const unavailable = () => res.status(404).json({error:'File not found or expired',code:'preview_source_unavailable'})
      try {
        const source = await executeWithCurrentAuthority(() => readPreview(ctx,req.params.id))
        if (!source) { unavailable(); return }
        if (representation === 'preview-url') {
          // Compatibility locator only. It requires the Authorization header
          // again when read and contains no reusable authority.
          res.json({url:`/api/files/${encodeURIComponent(req.params.id)}/preview?workspaceId=${encodeURIComponent(ctx.workspaceId)}`,requiresAuth:true})
          return
        }
        const {file,originalContent} = source
        const inline = (value:string|null) => {
          const match=value?.match(/^data:[^;]+;base64,([A-Za-z0-9+/=\r\n]+)$/)
          return match ? Buffer.from(match[1]!,'base64') : null
        }
        let bytes:Uint8Array|null, mime=file.mimeType
        if (representation === 'preview-pdf') {
          mime='application/pdf'
          if (file.mimeType==='application/pdf') bytes=inline(file.content)
          else {
            const format=documentFormatFromMetadata(file.mimeType,file.fileName)
            const original=inline(originalContent) ?? (format==='pdf' ? inline(file.content) : null)
            if (!format || (format==='pdf' && !isGenericPdf(file.mimeType,original))) { res.status(415).json({error:'This file type has no PDF preview',code:'preview_unsupported'}); return }
            if (!original) { unavailable(); return }
            bytes=format==='pdf' ? original : await renderPdf(ctx.workspaceId,original,DOCUMENT_FORMATS[format].extensions[0]!)
          }
        } else {
          bytes=inline(originalContent)??inline(file.content)
          if (!bytes && (file.mimeType.startsWith('text/') || file.mimeType==='application/json')) bytes=Buffer.from(file.content,'utf8')
        }
        if (!bytes) { unavailable(); return }
        const started=performance.now()
        const current=await executeWithCurrentAuthority(() => readPreview(ctx,req.params.id))
        const validForMs=Math.floor((current?.validForMs??0)-(performance.now()-started))
        if (!current || current.revision!==source.revision || !Number.isFinite(validForMs) || validForMs<=0) { unavailable(); return }
        setMediaReadHeaders(res, bytes, validForMs)
        res.setHeader('Content-Type',mime)
        res.setHeader('Content-Disposition','inline')
        res.setHeader('Content-Length',String(bytes.length))
        res.send(Buffer.from(bytes))
      } catch (err) {
        if (err instanceof LibreOfficeError) {
          res.status(err.code==='timeout'?504:503).json({error:'PDF preview could not be generated',code:'pdf_unavailable'})
          return
        }
        console.error('File preview error:',err)
        res.status(500).json({error:'Failed to load preview'})
      }
    })
  }

  // Map multer limit rejections to a clear 413 instead of the generic 500 a
  // thrown MulterError would otherwise surface. The web client guards before
  // POST (`use-file-attachments.ts` → `partitionUpload`), so this is
  // defense-in-depth for direct API callers. Cache uploads remain at 20 MiB;
  // durable ingest has 30 MiB of usable room below Cloud Run's 32 MiB edge
  // cap. See
  // docs/architecture/features/files.md → "Upload limits".
  router.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (err instanceof MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        const maxFileSize = req.path === '/ingest' || req.path === '/store'
          ? MAX_INGEST_FILE_SIZE
          : MAX_CACHE_FILE_SIZE
        res.status(413).json({
          error: 'file_too_large',
          detail: `Each file must be ${maxFileSize / (1024 * 1024)} MB or smaller.`,
        })
        return
      }
      if (err.code === 'LIMIT_FILE_COUNT') {
        res.status(413).json({
          error: 'too_many_files',
          detail: `Attach at most ${MAX_FILES_PER_REQUEST} files per upload.`,
        })
        return
      }
      res.status(400).json({ error: 'upload_rejected', detail: err.message })
      return
    }
    next(err)
  })

  return router
}

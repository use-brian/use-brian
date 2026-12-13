/** OSS recording upload and queue routes. [COMP:recordings/open-routes] */

import { Router } from 'express'
import {
  getEpisodeByIdSystem,
} from '../db/episodes-store.js'
import {
  getRecording,
  hasDownloadableRecordingMedia,
  listRecordings,
  LIST_RECORDINGS_LIMIT_MAX,
  updateRecording,
  type Recording,
} from '../db/recordings-store.js'
import { readRecordingRange } from '../db/retrieval-store.js'
import { listTasksBySourceEpisode } from '../db/tasks.js'
import { resolveWorkspaceViewpoint } from '../db/workspace-viewpoint.js'
import type { FilesClientResolver } from '../files/files-api.js'
import type { ChunkedFileUploadService } from '../files/chunked-upload.js'
import { adoptRecordingUpload, sendRecordingUploadError, type UploadAdoptionDeps } from '../recordings/upload-adoption.js'
import { probeRecordingDuration } from '../recordings/ffmpeg.js'
import { InvalidRecordingBlueprintError } from '../recordings/resolve-blueprint.js'

const MAX_RECORDING_DURATION_MS = 180 * 60 * 1000
export const TRANSCRIPT_PAGE = 200

type RouteDeps = UploadAdoptionDeps & {
  chunkedFileUploads?: ChunkedFileUploadService | null
  filesResolver: FilesClientResolver
  getRole: (userId: string, workspaceId: string) => Promise<string | null>
  enqueueJob: (input: {
    recordingId: string
    workspaceId: string
    actingUserId: string
    blueprintSlug?: string | null
    parentPageId?: string | null
  }) => Promise<{ enqueued: boolean; jobId: string | null }>
  hasProcessed: (recordingId: string) => Promise<boolean>
  resolvePageWorkspace?: (userId: string, pageId: string) => Promise<string | null>
  probe?: typeof probeRecordingDuration
  getRecording?: typeof getRecording
  listRecordings?: typeof listRecordings
  resolveViewpoint?: typeof resolveWorkspaceViewpoint
  readTranscript?: typeof readRecordingRange
  listTasks?: typeof listTasksBySourceEpisode
  getEpisode?: typeof getEpisodeByIdSystem
  updateRecording?: typeof updateRecording
}

function toClientRecording(recording: Recording) {
  return {
    recordingId: recording.id,
    title: recording.title ?? recording.fileName,
    fileName: recording.fileName,
    kind: recording.kind,
    status: recording.status,
    mime: recording.mime,
    durationMs: recording.durationMs,
    bytes: recording.bytes,
    occurredAt: recording.createdAt,
    truncated: recording.truncated,
    lastError: recording.lastError,
    hasTranscript: recording.transcriptFileId != null,
    hasDownloadableMedia: hasDownloadableRecordingMedia(recording),
    transcriptFileId: recording.transcriptFileId,
    participants: recording.participants,
  }
}

function userIdOf(req: unknown): string | undefined {
  return (req as { userId?: string }).userId
}

function probeFailureDetail(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.startsWith('ffprobe prerequisite failed:')
    ? message
    : `Could not read recording duration: ${message}`
}

async function recordingStorage(
  deps: RouteDeps,
  workspaceId: string,
  source: { storageUri?: string | null },
) {
  return source.storageUri
    ? deps.filesResolver.forUri(workspaceId, source.storageUri)
    : (await deps.filesResolver.forWorkspace(workspaceId)).gcs
}

export function openRecordingsRoutes(deps: RouteDeps): Router {
  const router = Router()

  router.get('/', async (req, res) => {
    const userId = userIdOf(req)
    if (!userId) return void res.status(401).json({ error: 'Unauthorized' })
    const { workspaceId, kind, status, q, limit } = req.query as Record<string, string | undefined>
    if (!workspaceId) return void res.status(400).json({ error: 'workspaceId is required' })
    if (!(await deps.getRole(userId, workspaceId))) {
      return void res.status(403).json({ error: 'Not a member of this workspace' })
    }
    const parsedLimit = limit ? Number(limit) : undefined
    if (parsedLimit !== undefined && (!Number.isFinite(parsedLimit) || parsedLimit < 1)) {
      return void res.status(400).json({ error: 'limit must be a positive number' })
    }
    const rows = await (deps.listRecordings ?? listRecordings)(
      userId,
      workspaceId,
      {
        ...(kind === 'memo' || kind === 'meeting' ? { kind } : {}),
        ...(status ? { status: status as Recording['status'] } : {}),
        ...(q?.trim() ? { q: q.trim() } : {}),
      },
      { limit: Math.min(parsedLimit ?? 20, LIST_RECORDINGS_LIMIT_MAX) },
    )
    res.json({ recordings: rows.map(toClientRecording) })
  })

  router.get('/:recordingId/media-url', async (req, res) => {
    const userId = userIdOf(req)
    if (!userId) return void res.status(401).json({ error: 'Unauthorized' })
    const recording = await (deps.getRecording ?? getRecording)(userId, req.params.recordingId)
    if (!recording) return void res.status(404).json({ error: 'Recording not found' })
    const storage = recording.storageUri
      ? await deps.filesResolver.forUri(recording.workspaceId, recording.storageUri)
      : (await deps.filesResolver.forWorkspace(recording.workspaceId)).gcs
    const ttlSec = 10 * 60
    const url = await storage.signedReadUrl(recording.gcsKey, ttlSec)
    res.json({
      url,
      expiresAt: new Date(Date.now() + ttlSec * 1000).toISOString(),
      mime: recording.mime,
      durationMs: recording.durationMs,
    })
  })

  router.post('/upload-url', async (req, res) => {
    const userId = userIdOf(req)
    if (!userId) return void res.status(401).json({ error: 'Unauthorized' })
    const { workspaceId, assistantId, fileName, mime, kind, sizeBytes } = (req.body ?? {}) as {
      workspaceId?: string
      assistantId?: string
      fileName?: string
      mime?: string
      kind?: string
      sizeBytes?: number
    }
    if (![workspaceId, assistantId, mime].every(value => typeof value === 'string' && value.length > 0) || !workspaceId || !assistantId || !mime) {
      return void res.status(400).json({ error: 'workspaceId, assistantId, and mime are required' })
    }
    if (!mime.startsWith('audio/') && !mime.startsWith('video/')) {
      return void res.status(400).json({ error: 'Only audio/video recordings are supported' })
    }
    if (kind !== undefined && kind !== 'memo' && kind !== 'meeting') {
      return void res.status(400).json({ error: "kind must be 'memo' or 'meeting'" })
    }
    if (!(await deps.getRole(userId, workspaceId))) {
      return void res.status(403).json({ error: 'Not a member of this workspace' })
    }

    if (!Number.isSafeInteger(sizeBytes) || sizeBytes! <= 0 || (fileName !== undefined && (typeof fileName !== 'string' || !fileName.trim()))) {
      return void res.status(400).json({ error: 'invalid_upload', detail: 'sizeBytes must be a positive integer and fileName must be non-empty' })
    }
    if (!deps.chunkedFileUploads) return void res.status(503).json({ error: 'file_storage_unavailable' })
    try {
      res.json(await deps.chunkedFileUploads.start({ workspaceId, userId }, {
        fileName: fileName ?? `recording-${crypto.randomUUID()}`, mime, sizeBytes: sizeBytes!,
      }))
    } catch (error) { sendRecordingUploadError(res, error) }
  })

  router.post('/complete-upload', async (req, res) => {
    const userId = userIdOf(req)
    if (!userId) return void res.status(401).json({ error: 'Unauthorized' })
    const { workspaceId, assistantId, uploadId, kind } = req.body ?? {}
    if (![workspaceId, assistantId, uploadId].every(value => typeof value === 'string' && value.length > 0)
      || (kind !== undefined && kind !== 'memo' && kind !== 'meeting')) {
      return void res.status(400).json({ error: 'invalid_upload' })
    }
    if (!(await deps.getRole(userId, workspaceId))) return void res.status(403).json({ error: 'Not a member of this workspace' })
    if (!deps.chunkedFileUploads) return void res.status(503).json({ error: 'file_storage_unavailable' })
    try {
      // assistantId is a compatibility field, not file scope or attribution.
      const file = await deps.chunkedFileUploads.complete({ workspaceId, userId }, uploadId)
      const recordingId = await adoptRecordingUpload(file, userId, workspaceId, kind, deps)
      res.json({ recordingId })
    } catch (error) { sendRecordingUploadError(res, error) }
  })

  router.get('/:recordingId/transcript', async (req, res) => {
    const userId = userIdOf(req)
    if (!userId) return void res.status(401).json({ error: 'Unauthorized' })
    const recording = await (deps.getRecording ?? getRecording)(userId, req.params.recordingId)
    if (!recording) return void res.status(404).json({ error: 'Recording not found' })

    const actor = await (deps.resolveViewpoint ?? resolveWorkspaceViewpoint)(userId, recording.workspaceId)
    if (!actor) return void res.status(403).json({ error: 'Forbidden' })

    const from = Number((req.query.fromIndex as string) ?? 0)
    const rawTo = req.query.toIndex as string | undefined
    if (!Number.isFinite(from) || from < 0) {
      return void res.status(400).json({ error: 'fromIndex must be a non-negative number' })
    }
    const to = Math.min(
      rawTo !== undefined ? Number(rawTo) : from + TRANSCRIPT_PAGE - 1,
      from + TRANSCRIPT_PAGE - 1,
    )
    if (!Number.isFinite(to) || to < from) {
      return void res.status(400).json({ error: 'toIndex must be >= fromIndex' })
    }

    const segments = await (deps.readTranscript ?? readRecordingRange)(actor, {
      recordingId: recording.id,
      fromIndex: from,
      toIndex: to,
    })
    res.json({
      recordingId: recording.id,
      fromIndex: from,
      toIndex: to,
      segments,
      hasMore: segments.length === to - from + 1,
    })
  })

  router.get('/:recordingId/tasks', async (req, res) => {
    const userId = userIdOf(req)
    if (!userId) return void res.status(401).json({ error: 'Unauthorized' })
    const recording = await (deps.getRecording ?? getRecording)(userId, req.params.recordingId)
    if (!recording) return void res.status(404).json({ error: 'Recording not found' })
    const actor = await (deps.resolveViewpoint ?? resolveWorkspaceViewpoint)(userId, recording.workspaceId)
    if (!actor) return void res.status(403).json({ error: 'Forbidden' })
    const tasks = await (deps.listTasks ?? listTasksBySourceEpisode)(actor, recording.id)
    res.json({ recordingId: recording.id, tasks })
  })

  // Bind diarized speaker labels to human names ("Speaker 1" → "Alice").
  // The transcript keeps its stable per-speaker labels; this mapping is
  // display metadata a member can fill in at any time after the meeting.
  router.patch('/:recordingId/participants', async (req, res) => {
    const userId = userIdOf(req)
    if (!userId) return void res.status(401).json({ error: 'Unauthorized' })
    const recording = await (deps.getRecording ?? getRecording)(userId, req.params.recordingId)
    if (!recording) return void res.status(404).json({ error: 'Recording not found' })
    const { participants } = (req.body ?? {}) as { participants?: unknown }
    if (!Array.isArray(participants) || participants.length > 64) {
      return void res.status(400).json({ error: 'participants must be an array' })
    }
    const cleaned: typeof recording.participants = []
    for (const entry of participants) {
      const row = entry as { speaker?: unknown; name?: unknown }
      if (typeof row.speaker !== 'string' || !row.speaker.trim() || row.speaker.length > 64) {
        return void res.status(400).json({ error: 'Each participant needs a speaker label' })
      }
      if (row.name !== undefined && (typeof row.name !== 'string' || row.name.length > 120)) {
        return void res.status(400).json({ error: 'Participant names must be short strings' })
      }
      const speaker = row.speaker.trim()
      const name = typeof row.name === 'string' ? row.name.trim() : ''
      const existing = recording.participants.find((participant) => participant.speaker === speaker)
      cleaned.push({
        speaker,
        ...(name ? { name } : {}),
        // The human rename prompt edits display text, not CRM identity. Keep a
        // validated tool-created contact link across a non-empty rename; an
        // empty name deliberately unbinds the participant completely.
        ...(name && existing?.contactId ? { contactId: existing.contactId } : {}),
        ...(name && existing?.email ? { email: existing.email } : {}),
      })
    }
    await (deps.updateRecording ?? updateRecording)(recording.id, { participants: cleaned })
    res.json({ ok: true, participants: cleaned })
  })

  // Keep the bare parameter route after every GET suffix so it cannot shadow
  // media, transcript, tasks, or future static read endpoints.
  router.get('/:recordingId', async (req, res) => {
    const userId = userIdOf(req)
    if (!userId) return void res.status(401).json({ error: 'Unauthorized' })
    const recording = await (deps.getRecording ?? getRecording)(userId, req.params.recordingId)
    if (!recording) return void res.status(404).json({ error: 'Recording not found' })
    res.json(toClientRecording(recording))
  })

  router.post('/:recordingId/estimate', async (req, res) => {
    const userId = userIdOf(req)
    if (!userId) return void res.status(401).json({ error: 'Unauthorized' })
    const episode = await (deps.getEpisode ?? getEpisodeByIdSystem)(userId, req.params.recordingId, {})
    if (!episode) return void res.status(404).json({ error: 'Recording not found' })
    if (!(await deps.getRole(userId, episode.workspaceId))) return void res.status(403).json({ error: 'Forbidden' })
    const source = (episode.sourceRef ?? {}) as { gcsKey?: string; storageUri?: string | null }
    if (!source.gcsKey) return void res.status(400).json({ error: 'Recording has no stored audio' })

    try {
      const storage = await recordingStorage(deps, episode.workspaceId, source)
      const durationMs = await (deps.probe ?? probeRecordingDuration)(await storage.signedReadUrl(source.gcsKey, 600))
      if (durationMs > MAX_RECORDING_DURATION_MS) {
        return void res.status(413).json({ error: 'too_long', ceilingMinutes: 180 })
      }
      // Estimate is also the chat staging boundary. Persist the proven
      // duration now so a recording can remain uploaded-but-unprocessed while
      // the conversation clarifies its purpose.
      await (deps.updateRecording ?? updateRecording)(episode.id, { durationMs })
      res.json({
        recordingId: episode.id,
        durationMs,
        durationSeconds: Math.round(durationMs / 1000),
        surchargeCredits: 0,
      })
    } catch (err) {
      const detail = probeFailureDetail(err)
      console.error(`[recordings] estimate failed for ${episode.id}: ${detail}`)
      const missingTool = /(?:ffmpeg|ffprobe).*ENOENT/i.test(detail)
      res.status(missingTool ? 503 : 422).json({
        error: missingTool ? 'recording_media_tools_unavailable' : 'could_not_read_duration',
        detail,
      })
    }
  })

  router.post('/:recordingId/process', async (req, res) => {
    const userId = userIdOf(req)
    if (!userId) return void res.status(401).json({ error: 'Unauthorized' })
    const episode = await (deps.getEpisode ?? getEpisodeByIdSystem)(userId, req.params.recordingId, {})
    if (!episode) return void res.status(404).json({ error: 'Recording not found' })
    if (!(await deps.getRole(userId, episode.workspaceId))) return void res.status(403).json({ error: 'Forbidden' })
    const source = (episode.sourceRef ?? {}) as { gcsKey?: string; storageUri?: string | null }
    if (!source.gcsKey) return void res.status(400).json({ error: 'Recording has no stored audio' })
    const { blueprintSlug, confirm, parentPageId } = (req.body ?? {}) as {
      blueprintSlug?: string
      confirm?: boolean
      parentPageId?: string | null
    }
    let destinationPageId: string | null = null
    if (typeof parentPageId === 'string' && parentPageId.trim()) {
      const pageId = parentPageId.trim()
      const pageWorkspace = deps.resolvePageWorkspace
        ? await deps.resolvePageWorkspace(userId, pageId)
        : null
      if (pageWorkspace !== episode.workspaceId) {
        return void res.status(400).json({
          error: 'invalid_destination',
          detail: 'The destination page does not exist in this workspace, or you cannot access it.',
        })
      }
      destinationPageId = pageId
    }
    if (confirm !== true && (await deps.hasProcessed(episode.id))) {
      return void res.status(409).json({
        requiresConfirmation: true,
        reason: 'already_processed',
        recordingId: episode.id,
      })
    }

    let durationMs: number
    try {
      const storage = await recordingStorage(deps, episode.workspaceId, source)
      durationMs = await (deps.probe ?? probeRecordingDuration)(await storage.signedReadUrl(source.gcsKey, 600))
    } catch (err) {
      const detail = probeFailureDetail(err)
      console.error(`[recordings] process preflight failed for ${episode.id}: ${detail}`)
      const missingTool = /(?:ffmpeg|ffprobe).*ENOENT/i.test(detail)
      return void res.status(missingTool ? 503 : 422).json({ error: missingTool ? 'recording_media_tools_unavailable' : 'could_not_read_duration', detail })
    }
    if (durationMs > MAX_RECORDING_DURATION_MS) return void res.status(413).json({ error: 'too_long' })

    // Preflight crosses storage I/O: authorize the requester again, never the
    // historical author. The worker rechecks this same actor at execution.
    if (!(await deps.getRole(userId, episode.workspaceId))
      || !(await (deps.getEpisode ?? getEpisodeByIdSystem)(userId, episode.id, {}))) {
      return void res.status(403).json({ error: 'Forbidden' })
    }

    let jobId: string | null
    try {
      ;({ jobId } = await deps.enqueueJob({
        recordingId: episode.id,
        workspaceId: episode.workspaceId,
        actingUserId: userId,
        blueprintSlug:
          typeof blueprintSlug === 'string' && blueprintSlug.trim() ? blueprintSlug.trim() : null,
        parentPageId: destinationPageId,
      }))
    } catch (error) {
      if (!(error instanceof InvalidRecordingBlueprintError)) throw error
      return void res.status(400).json({ error: 'invalid_blueprint', detail: error.message })
    }
    await (deps.updateRecording ?? updateRecording)(episode.id, { status: 'queued', durationMs })
    // UI status lives in recordings/job metadata, not immutable provenance.
    res.status(202).json({ recordingId: episode.id, status: 'queued', jobId })
  })

  return router
}

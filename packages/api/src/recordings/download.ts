/** Original recording downloads for authenticated UI and MCP. [COMP:recordings/download] */
import type { AccessContext } from '@use-brian/agent-runtime/security/access-context.js'
import { scopeEvidenceFromRows } from '@use-brian/agent-runtime/security/context-scope.js'
import { actorFromContext } from '@use-brian/core/retrieval/tools.js'
import type { FileDownloadFormat, FilesApi } from '@use-brian/core/workspace-files/api.js'
import { ctxFor, type ResolveFileToolPolicy } from '@use-brian/core/workspace-files/tool-helpers.js'
import { createRecordingFileDownloadTool, type RecordingDownloadTicket } from '@use-brian/core/workspace-files/tools.js'
import { executeWithCurrentAuthority } from '../context-scope/authority-lease.js'
import { getRecording, hasDownloadableRecordingMedia, type Recording } from '../db/recordings-store.js'
import { AUDIO_EXPORT_SOURCE_TTL_SEC, FILE_DOWNLOAD_TTL_SEC, safeDownloadName, type PrepareAudioDownload } from '../files/file-download.js'
import { workspaceFileReadRevision, type FilesClientResolver } from '../files/files-api.js'
import type { GcsFilesClient } from '../files/gcs-client.js'

export type RecordingDownloadDeps = {
  filesApi: Pick<FilesApi, 'download' | 'stat'>
  filesResolver: FilesClientResolver
  /** Hosted legacy media without a URI was stored in the platform bucket. */
  legacyDefaultStorage?: GcsFilesClient
  prepareAudioDownload?: PrepareAudioDownload
  getRecording?: typeof getRecording
}

function sourceRevision(recording: Recording): string {
  return JSON.stringify([
    recording.id, recording.workspaceId, recording.mediaFileId, recording.gcsKey, recording.storageUri,
    recording.mime, recording.fileName, recording.bytes, recording.updatedAt,
  ])
}

export async function getRecordingDownload(
  deps: RecordingDownloadDeps,
  input: { recordingId: string; access: AccessContext; format?: FileDownloadFormat; refreshAccess?: () => Promise<AccessContext | null> },
) {
  const read = deps.getRecording ?? getRecording
  const { access, recordingId, format = 'original' } = input
  const recording = await executeWithCurrentAuthority(() => read(access, recordingId, { currentOnly: true }))
  if (!recording || recording.workspaceId !== access.workspaceId || !hasDownloadableRecordingMedia(recording)) return null
  const revision = sourceRevision(recording)

  let ticket: RecordingDownloadTicket
  let fileRevision: string | null = null
  let evidence = scopeEvidenceFromRows([recording])
  if (recording.mediaFileId) {
    // A bound file is the source of truth. Never sign the older recording key
    // when the canonical file is missing, no longer current or inaccessible.
    const context = ctxFor(access)
    const result = format === 'original'
      ? await deps.filesApi.download?.(context, recording.mediaFileId)
      : await deps.filesApi.download?.(context, recording.mediaFileId, format)
    if (!result?.ok) return null
    const { file, url, expiresAt, fileName } = result.value
    ticket = { url, expiresAt, fileName: fileName ?? safeDownloadName(file.name) }
    fileRevision = workspaceFileReadRevision(file)
    evidence = scopeEvidenceFromRows([recording, file])
  } else {
    const { workspaceId, storageUri, gcsKey } = recording
    const mime = recording.mime.toLowerCase()
    if (format === 'audio' && !mime.startsWith('video/') && !mime.startsWith('audio/')) return null
    const exportAudio = format === 'audio' && mime.startsWith('video/')
    const prepareAudio = deps.prepareAudioDownload
    if (exportAudio && !prepareAudio) throw new Error('audio_export_unavailable')
    const storage = storageUri
      ? await deps.filesResolver.forUri(workspaceId, storageUri)
      : deps.legacyDefaultStorage ?? (await deps.filesResolver.forWorkspace(workspaceId)).gcs
    const object = await storage.statBlob(gcsKey)
    if (!object || object.sizeBytes <= 0) return null
    const fileName = safeDownloadName(recording.fileName?.trim() || `recording-${recording.id}`)
    const ttlSec = exportAudio ? AUDIO_EXPORT_SOURCE_TTL_SEC : FILE_DOWNLOAD_TTL_SEC
    const expiresAt = new Date(Date.now() + ttlSec * 1000).toISOString()
    const url = exportAudio ? await storage.signedReadUrl(gcsKey, ttlSec) : await storage.signedReadUrl(gcsKey, ttlSec, { downloadName: fileName })
    ticket = { url, expiresAt, fileName }
    if (exportAudio && prepareAudio) ticket = prepareAudio(ticket)
  }
  // A local provider without a public signer can return a server-only
  // filesystem URI for playback jobs. It is not a client download URL.
  if (!/^https?:\/\//i.test(ticket.url)) return null

  // Only return the bearer ticket once the issuing viewer can still read this
  // exact source. A reclassified or replaced recording must be retried.
  const stillCurrent = await executeWithCurrentAuthority(async () => {
    const currentAccess = input.refreshAccess ? await input.refreshAccess() : access
    if (!currentAccess || currentAccess.workspaceId !== access.workspaceId || currentAccess.userId !== access.userId) return false
    const current = await read(currentAccess, recordingId, { currentOnly: true })
    if (!current || !hasDownloadableRecordingMedia(current) || sourceRevision(current) !== revision) return false
    if (!current.mediaFileId) return true
    const file = await deps.filesApi.stat(ctxFor(currentAccess), current.mediaFileId)
    return file.ok && workspaceFileReadRevision(file.value) === fileRevision
  })
  if (!stillCurrent) return null
  return { ticket, evidence }
}

export function createGetRecordingDownloadTool(
  deps: RecordingDownloadDeps,
  resolvePolicy?: ResolveFileToolPolicy,
) {
  return createRecordingFileDownloadTool(async (recordingId, context, format) => {
    const access = actorFromContext(context)
    return 'error' in access ? null : getRecordingDownload(deps, { recordingId, access, format })
  }, resolvePolicy)
}

/** [COMP:recordings/download] Authenticated attachment tickets for both editions. */
import { Router } from 'express'
import { z } from 'zod'
import { FILE_DOWNLOAD_FORMATS } from '@use-brian/core/workspace-files/api.js'
import { getRecording } from '../db/recordings-store.js'
import { resolveWorkspaceViewpoint } from '../db/workspace-viewpoint.js'
import { getRecordingDownload, type RecordingDownloadDeps } from './download.js'

export function recordingDownloadRoutes(deps: RecordingDownloadDeps & {
  resolveViewpoint?: typeof resolveWorkspaceViewpoint
}): Router {
  const router = Router()
  const read = deps.getRecording ?? getRecording
  const resolveViewpoint = deps.resolveViewpoint ?? resolveWorkspaceViewpoint

  router.get('/:recordingId/download', async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store')
    const userId = (req as unknown as { userId?: string }).userId
    if (!userId) return void res.status(401).json({ error: 'Unauthorized' })
    const recordingId = z.string().uuid().safeParse(req.params.recordingId)
    if (!recordingId.success) return void res.status(400).json({ error: 'invalid_recording_id' })
    const format = z.enum(FILE_DOWNLOAD_FORMATS).default('original').safeParse(req.query.format)
    if (!format.success) return void res.status(400).json({ error: 'invalid_download_format' })
    const unavailable = () => res.status(404).json({ error: 'recording_download_unavailable' })

    try {
      const recording = await read(userId, recordingId.data, { currentOnly: true })
      if (!recording) return void unavailable()
      const refreshAccess = () => resolveViewpoint(userId, recording.workspaceId)
      const access = await refreshAccess()
      if (!access) return void unavailable()
      const result = await getRecordingDownload(deps, { recordingId: recordingId.data, access, refreshAccess, format: format.data })
      if (!result) return void unavailable()
      res.json(result.ticket)
    } catch {
      // A signer error can contain provider URLs or credentials. Never log or
      // send that underlying response from this route.
      res.status(503).json({ error: 'recording_download_failed' })
    }
  })
  return router
}

/** [COMP:recordings/download] Original media retrieval at the HTTP and tool boundaries. */
import express from 'express'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import type { AccessContext } from '@use-brian/agent-runtime/security/access-context.js'
import type { ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import type { WorkspaceFile } from '@use-brian/core/workspace-files/types.js'
import type { Recording } from '../../db/recordings-store.js'
import type { GcsFilesClient } from '../../files/gcs-client.js'
import { createGetRecordingDownloadTool, type RecordingDownloadDeps } from '../download.js'
import { recordingDownloadRoutes } from '../download-routes.js'

const RECORDING_ID = '00000000-0000-4000-8000-000000000001'
const FILE_ID = '00000000-0000-4000-8000-000000000002'
const ACTOR: AccessContext = { userId: 'member', workspaceId: 'workspace', assistantId: 'assistant', assistantKind: 'primary', clearance: 'internal' }
const RECORDING: Recording = {
  id: RECORDING_ID, workspaceId: ACTOR.workspaceId, kind: 'meeting', status: 'processing', title: 'Planning call',
  fileName: 'Planning call.webm', mime: 'video/webm', gcsKey: 'old/recordings/key', storageUri: 'gs://team-storage/old/recordings/key',
  bytes: 800 * 1024 ** 2, durationMs: 1_000, transcriptFileId: null, mediaFileId: FILE_ID, participants: [], truncated: false,
  lastError: null, deleteAfter: null, userId: null, assistantId: ACTOR.assistantId, sensitivity: 'internal',
  compartments: [], projectIds: [], createdByUserId: ACTOR.userId,
  createdAt: new Date('2026-09-02T12:00:00Z'), updatedAt: new Date('2026-09-02T12:07:00Z'),
}
const CANONICAL_TICKET = { url: 'https://files.example.invalid/original?signature=test', expiresAt: '2026-09-02T12:08:00.000Z' }
const AUDIO_TICKET = { url: 'https://api.example.invalid/audio-ticket', expiresAt: '2026-09-02T12:08:00.000Z', fileName: 'Planning call.m4a' }
const FILE = { id: FILE_ID, name: RECORDING.fileName } as WorkspaceFile

function fixture(recording: Recording = RECORDING, signedIn = true) {
  const getRecording = vi.fn<NonNullable<RecordingDownloadDeps['getRecording']>>().mockResolvedValue(recording)
  const resolveViewpoint = vi.fn().mockResolvedValue(ACTOR)
  const download = vi.fn<NonNullable<RecordingDownloadDeps['filesApi']['download']>>().mockResolvedValue({
    ok: true, value: { ...CANONICAL_TICKET, file: FILE },
  })
  const stat = vi.fn<RecordingDownloadDeps['filesApi']['stat']>().mockResolvedValue({ ok: true, value: FILE })
  const signedReadUrl = vi.fn<GcsFilesClient['signedReadUrl']>().mockResolvedValue('https://files.example.invalid/legacy?signature=test')
  const statBlob = vi.fn<GcsFilesClient['statBlob']>().mockResolvedValue({
    sizeBytes: RECORDING.bytes!, mime: RECORDING.mime, updatedAt: null,
  })
  const storage = { signedReadUrl, statBlob } as unknown as GcsFilesClient
  const forUri = vi.fn().mockResolvedValue(storage)
  const forWorkspace = vi.fn().mockResolvedValue({ gcs: storage, bucket: 'default-storage', byo: false })
  const prepareAudioDownload = vi.fn(() => AUDIO_TICKET)
  const deps: RecordingDownloadDeps = { getRecording, filesApi: { download, stat }, filesResolver: { forUri, forWorkspace }, prepareAudioDownload }
  const app = express()
  if (signedIn) app.use((req, _res, next) => { Object.assign(req, { userId: ACTOR.userId }); next() })
  app.use('/api/recordings', recordingDownloadRoutes({ ...deps, resolveViewpoint }))
  return { app, deps, getRecording, resolveViewpoint, download, stat, statBlob, signedReadUrl, forUri, forWorkspace, prepareAudioDownload }
}

const route = `/api/recordings/${RECORDING_ID}/download`

describe('[COMP:recordings/download]', () => {
  it('returns a current canonical file ticket while transcription is processing', async () => {
    const f = fixture()
    const res = await request(f.app).get(route).expect(200)
    expect(res.headers['cache-control']).toBe('private, no-store')
    expect(res.body).toEqual({ ...CANONICAL_TICKET, fileName: RECORDING.fileName })
    expect(f.download).toHaveBeenCalledWith(expect.objectContaining({ userId: ACTOR.userId, workspaceId: ACTOR.workspaceId }), FILE_ID)
    expect(f.getRecording).toHaveBeenLastCalledWith(ACTOR, RECORDING_ID, { currentOnly: true })
    expect(f.signedReadUrl).not.toHaveBeenCalled()
  })

  it('requires authentication and does not sign reserved upload rows', async () => {
    const anonymous = fixture(RECORDING, false)
    await request(anonymous.app).get(route).expect(401)
    expect(anonymous.getRecording).not.toHaveBeenCalled()
    const pending = fixture({ ...RECORDING, status: 'awaiting_upload', mediaFileId: null, durationMs: null })
    await request(pending.app).get(route).expect(404)
    expect(pending.download).not.toHaveBeenCalled()
    expect(pending.signedReadUrl).not.toHaveBeenCalled()
  })

  it('offers verified originals staged before the user starts transcription', async () => {
    const staged = fixture({ ...RECORDING, status: 'awaiting_upload', durationMs: null })
    await request(staged.app).get(route).expect(200)
    expect(staged.download).toHaveBeenCalledTimes(1)

    const legacy = fixture({ ...RECORDING, status: 'awaiting_upload', mediaFileId: null })
    await request(legacy.app).get(route).expect(200)
    expect(legacy.statBlob).toHaveBeenCalledTimes(1)
    legacy.statBlob.mockResolvedValue(null)
    await request(legacy.app).get(route).expect(404)
    expect(legacy.signedReadUrl).toHaveBeenCalledTimes(1)
  })

  it('never falls back to legacy storage when the bound file is unavailable', async () => {
    const f = fixture()
    f.download.mockResolvedValue({ ok: false, error: { kind: 'not_found', reference: FILE_ID } })
    await request(f.app).get(route).expect(404)
    expect(f.forUri).not.toHaveBeenCalled()
    expect(f.signedReadUrl).not.toHaveBeenCalled()
  })

  it('uses the same authorized audio representation through REST and the recording tool', async () => {
    const f = fixture()
    f.download.mockResolvedValue({ ok: true, value: { ...AUDIO_TICKET, file: FILE } })
    await request(f.app).get(route + '?format=audio').expect(200, AUDIO_TICKET)
    const tool = createGetRecordingDownloadTool(f.deps)
    expect(await tool.execute({ recordingId: RECORDING_ID, format: 'audio' }, ACTOR as ToolContext)).toMatchObject({ data: AUDIO_TICKET })
    expect(f.download.mock.calls.map(call => call[2])).toEqual(['audio', 'audio'])
    await request(f.app).get(route + '?format=mp3').expect(400)
    expect(f.download).toHaveBeenCalledTimes(2)
  })

  it('exports legacy video without a file binding through the same audio issuer', async () => {
    const f = fixture({ ...RECORDING, mediaFileId: null })
    await request(f.app).get(route + '?format=audio').expect(200, AUDIO_TICKET)
    expect(f.statBlob).toHaveBeenCalledWith(RECORDING.gcsKey)
    expect(f.signedReadUrl).toHaveBeenCalledWith(RECORDING.gcsKey, 900)
    expect(f.prepareAudioDownload).toHaveBeenCalledWith({
      url: 'https://files.example.invalid/legacy?signature=test', expiresAt: expect.any(String), fileName: RECORDING.fileName,
    })
    expect(f.download).not.toHaveBeenCalled()
  })

  it('signs legacy captures against their own storage as a named attachment', async () => {
    const f = fixture({ ...RECORDING, mediaFileId: null, status: 'failed' })
    const res = await request(f.app).get(route).expect(200)
    expect(f.forUri).toHaveBeenCalledWith(RECORDING.workspaceId, RECORDING.storageUri)
    expect(f.statBlob).toHaveBeenCalledWith(RECORDING.gcsKey)
    expect(f.signedReadUrl).toHaveBeenCalledWith(RECORDING.gcsKey, 60, { downloadName: RECORDING.fileName })
    expect(res.body).toEqual({ url: 'https://files.example.invalid/legacy?signature=test', fileName: RECORDING.fileName, expiresAt: expect.any(String) })
  })

  it('withholds an issued URL when the source or human authority changes before delivery', async () => {
    const revoked = fixture()
    revoked.resolveViewpoint.mockResolvedValueOnce(ACTOR).mockResolvedValueOnce(null)
    const changed = fixture({ ...RECORDING, mediaFileId: null })
    changed.getRecording.mockResolvedValueOnce(RECORDING)
      .mockResolvedValueOnce({ ...RECORDING, mediaFileId: null })
      .mockResolvedValueOnce({ ...RECORDING, mediaFileId: null, gcsKey: 'replacement-key' })
    const fileRevoked = fixture()
    fileRevoked.stat.mockResolvedValue({ ok: false, error: { kind: 'not_found', reference: FILE_ID } })
    for (const f of [revoked, changed, fileRevoked]) {
      const res = await request(f.app).get(route).expect(404)
      expect(res.body).toEqual({ error: 'recording_download_unavailable' })
    }
  })

  it('rejects foreign workspace rows and respects existing Files download policy through the tool', async () => {
    const f = fixture({ ...RECORDING, workspaceId: 'foreign-workspace' })
    const toolContext = ACTOR as ToolContext
    const tool = createGetRecordingDownloadTool(f.deps)
    expect(await tool.execute({ recordingId: RECORDING_ID }, toolContext)).toMatchObject({ isError: true })
    expect(f.download).not.toHaveBeenCalled()
    f.getRecording.mockResolvedValue(RECORDING)
    const blocked = createGetRecordingDownloadTool(f.deps, async name => name === 'getFileDownload' ? 'block' : 'allow')
    expect(await blocked.execute({ recordingId: RECORDING_ID }, toolContext)).toMatchObject({ isError: true })
    expect(f.download).not.toHaveBeenCalled()
    expect(await tool.execute({ recordingId: RECORDING_ID }, toolContext)).toMatchObject({
      data: { ...CANONICAL_TICKET, fileName: RECORDING.fileName },
    })
  })
})

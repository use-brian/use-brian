import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createHash } from 'node:crypto'
import request from 'supertest'
import { createTestApp } from './helpers.js'
import { docFilesRoutes, type DocFilesDeps } from '../doc-files.js'
import { LibreOfficeError } from '@use-brian/core/files/libreoffice.js'

/** Durable, authenticated doc media. [COMP:api/doc-files] */

function makeDeps(over: Partial<DocFilesDeps> = {}): DocFilesDeps {
  return {
    filesApi: {
      writeBytes: vi.fn(),
      readBytes: vi.fn(),
      download: vi.fn(),
    } as unknown as DocFilesDeps['filesApi'],
    // Member by default (internal clearance); override per-test for the 403 path.
    membership: vi.fn().mockResolvedValue({ clearance: 'internal' }),
    readProjection: vi.fn().mockResolvedValue({file:{id:'wf_1',mime:'image/png'},validForMs:5000}),
    ...over,
  }
}

describe('[COMP:api/doc-files] Doc-block media routes', () => {
  beforeEach(() => vi.clearAllMocks())

  // ── POST /:workspaceId/upload ───────────────────────────────────

  it('uploads an image into workspace_files under a /doc/ path and returns a durable ref', async () => {
    const deps = makeDeps()
    vi.mocked(deps.filesApi.writeBytes).mockResolvedValue({
      ok: true,
      value: { id: 'wf_1', mime: 'image/png', sizeBytes: 4 },
    } as never)

    const app = createTestApp('/api/doc-files', docFilesRoutes(deps), { userId: 'u_1' })
    const res = await request(app)
      .post('/api/doc-files/ws_1/upload')
      .attach('files', Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
        filename: 'shot.png',
        contentType: 'image/png',
      })

    expect(res.status).toBe(200)
    expect(res.body.files).toHaveLength(1)
    expect(res.body.files[0]).toMatchObject({
      id: 'wf_1',
      bucket: 'workspace_files',
      path: 'wf_1', // path === id by contract
      mimeType: 'image/png',
      sizeBytes: 4,
      name: 'shot.png',
    })

    // Written to the reserved /doc/ prefix (the brain-exclusion key).
    const [ctx, params] = vi.mocked(deps.filesApi.writeBytes).mock.calls[0]
    expect(ctx).toMatchObject({ workspaceId: 'ws_1', userId: 'u_1', clearance: 'internal' })
    expect(params.path).toMatch(/^\/doc\/.*shot\.png$/)
    expect(params.mime).toBe('image/png')
  })

  it('returns JSON 413 at the multipart size limit before storing any files', async () => {
    const deps = makeDeps()
    const app = createTestApp('/api/doc-files', docFilesRoutes(deps), { userId: 'u_1' })
    const res = await request(app)
      .post('/api/doc-files/ws_1/upload')
      .attach('files', Buffer.from('hello'), 'note.txt')
      .attach('files', Buffer.alloc(20 * 1024 * 1024), { filename: 'meeting.mp3', contentType: 'audio/mpeg' })

    expect(res.status).toBe(413)
    expect(res.body.error).toBe('file_too_large')
    expect(deps.filesApi.writeBytes).not.toHaveBeenCalled()
  })

  it('rejects a non-member upload with 403 and never writes', async () => {
    const deps = makeDeps({ membership: vi.fn().mockResolvedValue(null) })
    const app = createTestApp('/api/doc-files', docFilesRoutes(deps), { userId: 'u_outsider' })

    const res = await request(app)
      .post('/api/doc-files/ws_1/upload')
      .attach('files', Buffer.from('x'), { filename: 'a.png', contentType: 'image/png' })

    expect(res.status).toBe(403)
    expect(deps.filesApi.writeBytes).not.toHaveBeenCalled()
  })

  it('returns a per-file error for a disallowed MIME type', async () => {
    const deps = makeDeps()
    const app = createTestApp('/api/doc-files', docFilesRoutes(deps), { userId: 'u_1' })

    const res = await request(app)
      .post('/api/doc-files/ws_1/upload')
      .attach('files', Buffer.from('MZ'), {
        filename: 'evil.exe',
        contentType: 'application/x-msdownload',
      })

    expect(res.status).toBe(200)
    expect(res.body.files[0].code).toBe('unsupported_type')
    expect(res.body.files[0].error).toMatch(/Unsupported file type/)
    expect(deps.filesApi.writeBytes).not.toHaveBeenCalled()
  })

  it.each(['', '?redirect=0'])('returns authenticated no-store bytes without a storage capability (%s)', async query => {
    const deps = makeDeps()
    vi.mocked(deps.filesApi.readBytes).mockResolvedValue({ok:true,value:{file:{id:'wf_1',mime:'image/png'},bytes:Buffer.from([1,2,3])}} as never)
    const app = createTestApp('/api/doc-files', docFilesRoutes(deps), {userId:'u_1'})
    const res = await request(app).get(`/api/doc-files/ws_1/wf_1${query}`)
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('image/png')
    expect(res.headers['cache-control']).toBe('private, no-store')
    expect(Number(res.headers['x-brian-media-valid-for-ms'])).toBeGreaterThan(0)
    expect(Number(res.headers['x-brian-media-valid-for-ms'])).toBeLessThanOrEqual(5000)
    expect(res.headers['access-control-expose-headers']).toContain('X-Brian-Media-Valid-For-Ms')
    expect(res.headers['access-control-expose-headers']).toContain('ETag')
    expect(res.headers.etag).toBe(`"sha256-${createHash('sha256').update(Buffer.from([1,2,3])).digest('hex')}"`)
    expect(res.headers.location).toBeUndefined()
    expect(Buffer.from(res.body)).toEqual(Buffer.from([1,2,3]))
    expect(deps.filesApi.readBytes).toHaveBeenCalledWith({workspaceId:'ws_1',userId:'u_1',assistantId:null,clearance:'internal'},'wf_1')
  })

  it('returns JSON media as file content, not signed-read instructions', async () => {
    const deps=makeDeps()
    vi.mocked(deps.filesApi.readBytes).mockResolvedValue({ok:true,value:{file:{id:'wf_1',mime:'application/json'},bytes:Buffer.from('{"report":"fixture"}')}} as never)
    const res=await request(createTestApp('/api/doc-files',docFilesRoutes(deps),{userId:'u_1'})).get('/api/doc-files/ws_1/wf_1?redirect=0')
    expect(res.status).toBe(200);expect(res.body).toEqual({report:'fixture'});expect(res.headers.location).toBeUndefined()
  })

  it('returns an authorized attachment ticket without reading the recording bytes', async () => {
    const deps = makeDeps()
    const url = 'https://storage.example/recording?signature=test'
    const expiresAt = '2026-01-01T00:01:00.000Z'
    vi.mocked(deps.filesApi.download!).mockResolvedValue({
      ok: true,
      value: { file: { name: 'Réunion.webm' }, url, expiresAt },
    } as never)
    const app = createTestApp('/api/doc-files', docFilesRoutes(deps), { userId: 'u_1' })
    const response = await request(app).get('/api/doc-files/ws_1/wf_1/download').expect(200)

    expect(response.body).toEqual({ fileName: 'Réunion.webm', url, expiresAt })
    expect(response.headers['cache-control']).toBe('private, no-store')
    expect(deps.filesApi.download).toHaveBeenCalledWith({ workspaceId: 'ws_1', userId: 'u_1', assistantId: null, clearance: 'internal' }, 'wf_1')
    expect(deps.filesApi.readBytes).not.toHaveBeenCalled()
  })

  it('refuses an outsider before requesting any signed file URL', async () => {
    const deps = makeDeps({ membership: vi.fn().mockResolvedValue(null) })
    const app = createTestApp('/api/doc-files', docFilesRoutes(deps), { userId: 'u_outsider' })
    await request(app).get('/api/doc-files/ws_1/wf_1/download').expect(403)
    expect(deps.filesApi.download).not.toHaveBeenCalled()
  })

  it('forwards the audio format and returns the derived attachment filename', async () => {
    const deps = makeDeps()
    const ticket = { fileName: 'Réunion.m4a', url: 'https://api.example/audio-ticket', expiresAt: '2026-01-01T00:01:00.000Z' }
    vi.mocked(deps.filesApi.download!).mockResolvedValue({ ok: true, value: { ...ticket, file: { name: 'Réunion.webm' } } } as never)
    const app = createTestApp('/api/doc-files', docFilesRoutes(deps), { userId: 'u_1' })
    await request(app).get('/api/doc-files/ws_1/wf_1/download?format=audio').expect(200, ticket)
    expect(deps.filesApi.download).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws_1', userId: 'u_1' }), 'wf_1', 'audio')
    expect(deps.filesApi.readBytes).not.toHaveBeenCalled()
    await request(app).get('/api/doc-files/ws_1/wf_1/download?format=audio&format=original').expect(400)
    expect(deps.filesApi.download).toHaveBeenCalledTimes(1)

    vi.mocked(deps.filesApi.download!).mockResolvedValue({ ok: false, error: { kind: 'audio_export_unsupported' } })
    await request(app).get('/api/doc-files/ws_1/wf_1/download?format=audio').expect(415, { error: 'audio_export_unsupported' })
  })

  it('returns no ticket when the authorized file is unavailable', async () => {
    const deps = makeDeps()
    vi.mocked(deps.filesApi.download!).mockResolvedValue({
      ok: false,
      error: { kind: 'not_found', reference: 'wf_1' },
    })
    const app = createTestApp('/api/doc-files', docFilesRoutes(deps), { userId: 'u_1' })
    await request(app).get('/api/doc-files/ws_1/wf_1/download').expect(404, { error: 'File not found' })
  })

  describe('durable document PDF previews', () => {
    const file = { id: 'wf_1', name: 'notes.docx', mime: 'application/octet-stream' }
    const officeBytes = Buffer.from('original')
    const pdfBytes = Buffer.from('%PDF-rendition')
    const url = '/api/doc-files/ws_1/wf_1'
    function setup() {
      const convertPdf = vi.fn<NonNullable<DocFilesDeps['convertPdf']>>().mockResolvedValue(pdfBytes)
      const deps = makeDeps({ convertPdf })
      vi.mocked(deps.filesApi.readBytes).mockResolvedValue({ ok: true, value: { file, bytes: officeBytes } } as never)
      vi.mocked(deps.readProjection).mockResolvedValue({ file, validForMs: 5000 } as never)
      const app = createTestApp('/api/doc-files', docFilesRoutes(deps), { userId: 'u_1' })
      return { app, deps, convertPdf }
    }

    it('reuses the same rendered PDF on renewal and preserves the original download', async () => {
      const { app, deps, convertPdf } = setup()
      const original = await request(app).get(url)
      expect(original.body).toEqual(officeBytes)
      expect(convertPdf).not.toHaveBeenCalled()
      for (let i = 0; i < 2; i++) {
        const res = await request(app).get(url + '?as=pdf')
        expect(res.status).toBe(200)
        expect(res.body).toEqual(pdfBytes)
        expect(res.headers['content-type']).toBe('application/pdf')
        expect(res.headers['cache-control']).toBe('private, no-store')
        expect(Number(res.headers['x-brian-media-valid-for-ms'])).toBeGreaterThan(0)
      }
      expect(convertPdf).toHaveBeenCalledOnce()
      expect(convertPdf).toHaveBeenCalledWith(officeBytes, expect.objectContaining({ inputName: 'attachment.docx' }))
      expect(deps.readProjection).toHaveBeenCalledTimes(3)
      vi.mocked(deps.filesApi.readBytes).mockResolvedValue({ ok: true, value: { file, bytes: Buffer.from('revision') } } as never)
      await request(app).get(url + '?as=pdf').expect(200)
      expect(convertPdf).toHaveBeenCalledTimes(2)
    })

    it('withholds converted and reused bytes when the final authority or source has changed', async () => {
      const { app, deps, convertPdf } = setup()
      convertPdf.mockImplementationOnce(async () => {
        vi.mocked(deps.readProjection).mockResolvedValueOnce(null)
        return pdfBytes
      })
      await request(app).get(url + '?as=pdf').expect(404)
      vi.mocked(deps.readProjection).mockResolvedValueOnce({ file: { ...file, scopeVersion: 2 }, validForMs: 5000 } as never)
      const res = await request(app).get(url + '?as=pdf').expect(404)
      expect(res.headers['x-brian-media-valid-for-ms']).toBeUndefined()
      expect(convertPdf).toHaveBeenCalledOnce()
    })

    it('reports an unavailable converter while the original stays downloadable', async () => {
      const { app, convertPdf } = setup()
      convertPdf.mockRejectedValue(new LibreOfficeError('converter_unavailable'))
      await request(app).get(url + '?as=pdf').expect(503).expect(res => expect(res.body.code).toBe('pdf_unavailable'))
      await request(app).get(url).expect(200).expect(res => expect(res.body).toEqual(officeBytes))
    })

    it('rejects unsupported formats before invoking the converter', async () => {
      const { app, deps, convertPdf } = setup()
      vi.mocked(deps.filesApi.readBytes).mockResolvedValue({ ok: true, value: { file: { ...file, name: 'notes.bin' }, bytes: officeBytes } } as never)
      await request(app).get(url + '?as=pdf').expect(415)
      expect(convertPdf).not.toHaveBeenCalled()
    })

    it.each([
      ['application/octet-stream', '%PDF-1.7\nfixture', 200],
      ['application/octet-stream', 'ordinary binary data', 415],
      ['text/html', '%PDF-1.7\nfixture', 415],
    ] as const)('checks the actual file type for imported PDFs (%s, %s)', async (mime, content, status) => {
      const { app, deps, convertPdf } = setup()
      vi.mocked(deps.filesApi.readBytes).mockResolvedValue({ ok: true, value: {
        file: { ...file, name: 'notes.PDF', mime }, bytes: Buffer.from(content),
      } } as never)
      const res = await request(app).get(url + '?as=pdf').expect(status)
      if (status === 200) {
        expect(res.headers['content-type']).toBe('application/pdf')
        expect(res.body).toEqual(Buffer.from(content))
      }
      expect(convertPdf).not.toHaveBeenCalled()
    })
  })

  it('404s when current authority or the source changed during byte resolution', async () => {
    const deps=makeDeps()
    vi.mocked(deps.filesApi.readBytes).mockResolvedValue({ok:false,error:{kind:'not_found',reference:'wf_1'}})
    const res=await request(createTestApp('/api/doc-files',docFilesRoutes(deps),{userId:'u_1'})).get('/api/doc-files/ws_1/wf_1')
    expect(res.status).toBe(404);expect(res.body).toEqual({error:'File not found'})
  })

  it('rejects non-member reads before fetching bytes', async () => {
    const deps=makeDeps({membership:vi.fn().mockResolvedValue(null)})
    const res=await request(createTestApp('/api/doc-files',docFilesRoutes(deps),{userId:'outsider'})).get('/api/doc-files/ws_1/wf_1')
    expect(res.status).toBe(403);expect(deps.filesApi.readBytes).not.toHaveBeenCalled()
  })
  it.each(['missing','expired','changed'] as const)('withholds bytes when final projection is %s',async reason=>{
    const deps=makeDeps()
    vi.mocked(deps.filesApi.readBytes).mockResolvedValue({ok:true,value:{file:{id:'wf_1'},bytes:Buffer.from('protected')}} as never)
    vi.mocked(deps.readProjection).mockResolvedValue(reason==='missing'?null:{file:{id:'wf_1',scopeVersion:reason==='changed'?'2':undefined},validForMs:reason==='expired'?0:5000} as never)
    const res=await request(createTestApp('/api/doc-files',docFilesRoutes(deps),{userId:'u_1'})).get('/api/doc-files/ws_1/wf_1')
    expect(res.status).toBe(404);expect(res.text).not.toContain('protected');expect(res.headers['x-brian-media-valid-for-ms']).toBeUndefined()
  })

})

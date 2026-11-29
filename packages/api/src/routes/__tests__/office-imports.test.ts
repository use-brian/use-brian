import express from 'express'
import { APP_LEVEL_ASSISTANT_ID } from '@use-brian/shared'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { officeImportRoutes, type OfficeImportsRouteDeps } from '../office-imports.js'
import type { WorkspaceFile } from '@use-brian/core/workspace-files/types.js'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const body = { workspaceId: id(2), assistantId: id(3), family: 'document', sourceFileId: id(4), title: 'Imported report', sensitivity: 'internal', idempotencyKey: 'native-import-qa' }
function fixture(sourcePatch: Partial<WorkspaceFile> = {}) {
  const source = { id: id(4), workspaceId: id(2), sensitivity: 'internal', userId: null, assistantId: null, compartments: [], projectIds: [], ...sourcePatch } as WorkspaceFile
  const job = { id: id(6), artifactId: id(5), workspaceId: id(2), initiatedByUserId: id(1), jobKind: 'import', status: 'failed', brief: { sourceFileId: id(4) } }
  const deps = { getJob: vi.fn(async () => job), retryImport: vi.fn(async () => ({ ...job, status: 'queued' })), available: () => true, listSources: vi.fn(async () => [{ id: source.id, name: 'source.docx', title: null, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sensitivity: source.sensitivity }]), getSource: vi.fn(async () => source as WorkspaceFile | null), createShell: vi.fn(async () => ({ id: id(5) })), deleteEmptyShell: vi.fn(async () => true), createJob: vi.fn(async (_input: Parameters<OfficeImportsRouteDeps['createJob']>[0]) => ({ id: id(6), artifactId: id(5) })), wake: vi.fn() }
  const app = express(); app.use(express.json()); app.use((req, _res, next) => { (req as {userId?: string}).userId = id(1); next() }); app.use(officeImportRoutes(deps as unknown as OfficeImportsRouteDeps))
  return { app, deps }
}
describe('Native Office import admission', () => {
  it('lists source metadata without caching and binds the authenticated user', async () => {
    const f = fixture()
    const result = await request(f.app).get(`/import-sources?workspaceId=${id(2)}`)
    expect(result.status).toBe(200)
    expect(result.headers['cache-control']).toBe('private, no-store')
    expect(result.body.files[0].id).toBe(id(4))
    expect(f.deps.listSources).toHaveBeenCalledWith({ userId: id(1), workspaceId: id(2) })
    expect((await request(f.app).get('/import-sources?workspaceId=bad')).status).toBe(400)
  })
  it('requeues an owned failed import without creating another shell', async () => {
    const f = fixture()
    expect((await request(f.app).post(`/imports/${id(6)}/retry`)).status).toBe(202)
    expect(f.deps.retryImport).toHaveBeenCalledWith(id(1), id(6))
    expect(f.deps.createShell).not.toHaveBeenCalled()
  })
  it('does not retry a foreign-user or unavailable source job', async () => {
    const f = fixture(), job = await f.deps.getJob()
    f.deps.getJob.mockResolvedValue({ ...job, initiatedByUserId: id(99) })
    expect((await request(f.app).post(`/imports/${id(6)}/retry`)).status).toBe(404)
    f.deps.getJob.mockResolvedValue(job); f.deps.getSource.mockResolvedValue(null)
    expect((await request(f.app).post(`/imports/${id(6)}/retry`)).status).toBe(404)
    expect(f.deps.retryImport).not.toHaveBeenCalled()
  })
  it('normalizes the app-level UI assistant to a human import', async () => {
    const f = fixture()
    expect((await request(f.app).post('/imports').send({ ...body, assistantId: APP_LEVEL_ASSISTANT_ID })).status).toBe(202)
    expect(f.deps.createJob).toHaveBeenCalledWith(expect.objectContaining({ assistantId: null }))
  })
  it('imports without requiring an unrelated published template', async () => {
    const f = fixture(); const result = await request(f.app).post('/imports').send(body)
    expect(result.status).toBe(202)
    expect(f.deps.createShell).toHaveBeenCalledWith(expect.objectContaining({ templateVersionId: null }))
    expect(f.deps.createJob.mock.calls[0][0]).not.toHaveProperty('templateVersionId')
  })
  it('inherits source labels and context before creating a visible shell', async () => {
    const f = fixture({ sensitivity: 'confidential', compartments: ['finance'], projectIds: [id(9)] })
    expect((await request(f.app).post('/imports').send(body)).status).toBe(202)
    expect(f.deps.createShell).toHaveBeenCalledWith(expect.objectContaining({ sensitivity: 'confidential', requiredCompartments: ['finance'], projectIds: [id(9)] }))
    expect(f.deps.createJob.mock.calls[0][0]).toEqual(expect.objectContaining({ authorityProjection: expect.objectContaining({ sensitivity: 'confidential', compartments: ['finance'], projectIds: [id(9)] }) }))
  })
  it.each([{ userId: id(1) }, { assistantId: id(3) }])('does not promote private source bytes: %j', async patch => {
    const f = fixture(patch)
    expect((await request(f.app).post('/imports').send(body)).status).toBe(422)
    expect(f.deps.createShell).not.toHaveBeenCalled()
  })
  it('conceals unavailable or cross-workspace sources before creating a shell', async () => {
    const f = fixture({ workspaceId: id(10) })
    expect((await request(f.app).post('/imports').send(body)).status).toBe(404)
    f.deps.getSource.mockResolvedValue(null)
    expect((await request(f.app).post('/imports').send(body)).status).toBe(404)
    expect(f.deps.createShell).not.toHaveBeenCalled()
  })
})

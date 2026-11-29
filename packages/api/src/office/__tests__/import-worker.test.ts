import { beforeAll, describe, expect, it, vi } from 'vitest'
import { exportOfficeDocument } from '@use-brian/core/office/docx/index.js'
import type { DocumentSnapshot } from '@use-brian/office-model'
import type { OfficeGenerationJobRow } from '../../db/office-generation.js'
import type { OfficeImportWorkerDeps } from '../import-worker.js'
import { createOfficeImportWorker } from '../import-worker.js'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
let bytes: Uint8Array
beforeAll(async () => {
  const source: DocumentSnapshot = { schemaVersion: 1, capabilityVersion: 1, artifactId: id(101), workspaceId: id(102), rootId: id(104), family: 'document', title: 'Original', locale: 'en-US', defaultLanguage: 'en-US', templateVersionId: id(103), resources: [], accessibility: { title: 'Original' }, sections: [{ id: id(105), page: { widthPt: 612, heightPt: 792, marginTopPt: 72, marginRightPt: 72, marginBottomPt: 72, marginLeftPt: 72, orientation: 'portrait' }, header: [], footer: [], showPageNumber: false, nodes: [] }] }
  bytes = (await exportOfficeDocument(source)).bytes
})
function fixture() {
  const job = { id: id(8), artifactId: id(1), workspaceId: id(2), templateVersionId: id(3), initiatedByUserId: id(5), assistantId: id(6), jobKind: 'import', brief: { sourceFileId: id(7), family: 'document' } } as OfficeGenerationJobRow
  const store = { claim: vi.fn(async () => job as OfficeGenerationJobRow | null), appendEvent: vi.fn(async () => undefined), finish: vi.fn(async () => undefined) }
  const source = { bytes, binding: { fileId: id(7), workspaceId: id(2), scopeVersion: '1', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', hash: 'a'.repeat(64), sensitivity: 'internal' as const, compartments: [], projectIds: [] } }
  const deps = { store: store as unknown as OfficeImportWorkerDeps['store'], readSource: vi.fn(async () => source), context: vi.fn(async () => ({ artifactId: id(1), workspaceId: id(2), templateVersionId: id(3), title: 'Imported', locale: 'en-US', defaultLanguage: 'en-US' })),
    // Keep a legacy initializer spy: successful imports must not complete by
    // taking that uncheckpointed path instead of the durable publisher.
    initialize: vi.fn(async () => undefined), publish: vi.fn(async (_input: Parameters<OfficeImportWorkerDeps['publish']>[0]): Promise<void> => undefined),
  }
  return { job, store, deps, source, run: createOfficeImportWorker(deps) }
}

describe('Office native import durable publication', () => {
  it('waits for a committed initial version and live publication before reporting completion', async () => {
    const f = fixture()
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    f.deps.publish.mockImplementation(async () => pending)
    const run = f.run(id(5))
    await vi.waitFor(() => expect(f.deps.publish).toHaveBeenCalledOnce())
    expect(f.store.finish).not.toHaveBeenCalled()
    expect(f.deps.initialize).not.toHaveBeenCalled()
    expect(f.deps.publish).toHaveBeenCalledWith({ job: f.job, resources: [], sourceBinding: f.source.binding, snapshot: expect.objectContaining({ artifactId: id(1), workspaceId: id(2), templateVersionId: id(3), title: 'Imported' }) })
    release()
    expect(await run).toBe(true)
    expect(f.store.finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed', stage: 'completed' }))
  })

  it('does not claim a completed import when durable publication fails', async () => {
    const f = fixture()
    f.deps.publish.mockRejectedValue(new Error('durable checkpoint failed'))
    expect(await f.run(id(5))).toBe(true)
    expect(f.store.finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', errorDetail: 'durable checkpoint failed' }))
    expect(f.store.appendEvent.mock.calls.some(call => (call as unknown as [{ code: string }])[0].code === 'office.job.completed')).toBe(false)
  })

  it('does not publish malformed source bytes', async () => {
    const f = fixture(); f.deps.readSource.mockResolvedValue({ ...f.source, bytes: new Uint8Array([1, 2, 3]) })
    await f.run(id(5))
    expect(f.deps.publish).not.toHaveBeenCalled()
    expect(f.store.finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }))
  })

  it('does no work when no import lease is available', async () => {
    const f = fixture(); f.store.claim.mockResolvedValue(null)
    expect(await f.run(id(5))).toBe(false)
    expect(f.deps.readSource).not.toHaveBeenCalled()
    expect(f.deps.publish).not.toHaveBeenCalled()
    expect(f.store.finish).not.toHaveBeenCalled()
  })
})

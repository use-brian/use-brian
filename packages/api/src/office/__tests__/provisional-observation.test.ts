import { describe, expect, it, vi } from 'vitest'
import type { ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import type { OfficeArtifactRow } from '../../db/office-artifacts.js'
import { createOfficeService } from '../service.js'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const artifact: OfficeArtifactRow = { id: id(1), workspaceId: id(2), creatorUserId: id(3), ownerUserId: id(3), family: 'document', mode: 'artifact', title: 'Pending', templateVersionId: null, headVersionId: null, headVersion: 0, capabilityVersion: 1, sensitivity: 'internal', compartments: [], projectIds: [], defaultWorkspaceRole: 'view', lifecycleState: 'active', expiresAt: null, updatedAt: new Date(0) }
const context = { userId: id(3), workspaceId: id(2), clearance: 'internal', compartments: [], projectIds: [] } as unknown as ToolContext
const input = { context, userId: id(3), artifactId: id(1), clearance: 'internal' as const, compartmentGrant: [], projectGrant: [] }
function fixture(status: string, version = 0) {
  const captureObservation = vi.fn(async () => ({ resourceKind: 'office_observation', resourceId: id(4), version: '0', workspaceId: id(2), userId: null, assistantId: null, sensitivity: 'internal', compartments: [], projectIds: [] }))
  const getSnapshot = vi.fn(async () => null)
  const port = createOfficeService({ generationAvailable: () => true, createShell: vi.fn(), deleteEmptyShell: vi.fn(), getArtifact: async () => ({ ...artifact, headVersion: version }), resolveAccess: async () => ({ role: 'edit', canEdit: true, canComment: true }), raiseScope: vi.fn(), createJob: vi.fn(), latestJob: async () => ({ id: id(5), jobKind: 'create', status, stage: status }), getSnapshot, captureObservation, release: () => ({}) } as never)
  return { port, captureObservation, getSnapshot }
}

describe('provisional Office construction reads', () => {
  it.each(['queued', 'running'])('does not admit a mutable construction observation while the job is %s', async status => {
    const f = fixture(status)
    expect(await f.port.get(input)).toBeNull()
    expect(f.captureObservation).not.toHaveBeenCalled()
    expect(f.getSnapshot).not.toHaveBeenCalled()
  })
  it('also withholds a first committed head until its creation job has finished binding sources', async () => {
    const f = fixture('running', 1)
    expect(await f.port.get(input)).toBeNull()
    expect(f.captureObservation).not.toHaveBeenCalled()
  })
  it('does not remove the existing authorized non-agent progress projection', async () => {
    const f = fixture('running'), { context: _context, ...plain } = input
    expect(await f.port.get(plain)).toMatchObject({ job: { status: 'running' } })
  })
  it.each(['needs_input', 'completed'])('retains the existing guarded %s metadata path', async status => {
    const f = fixture(status)
    expect(await f.port.get(input)).toMatchObject({ job: { status } })
    expect(f.captureObservation).toHaveBeenCalledTimes(2)
  })
  it('refuses export before a first durable version without admitting a version-zero observation', async () => {
    const f = fixture('running')
    expect(await f.port.exportArtifact!(context, { artifactId: id(1), expectedVersion: 0, format: 'native' })).toMatchObject({ status: 409, body: { error: 'office_version_not_ready' } })
    expect(f.captureObservation).not.toHaveBeenCalled()
  })
})

/** [COMP:api/office-generation] */
import { describe, expect, it } from 'vitest'
import { buildOfficeSnapshotWrite, type OfficeSnapshotWriteInput } from '../snapshot-storage.js'

const artifactId = '7b2c3d4e-1234-4567-89ab-123456789abc'
const hash = 'a'.repeat(64)
const fixture = (): OfficeSnapshotWriteInput => ({
  userId: 'actor',
  artifact: {
    id: artifactId,
    workspaceId: '12345678-1234-4567-89ab-123456789abc',
    sensitivity: 'internal',
    compartments: ['current', 'high-water', 'current'],
    projectIds: ['project-b', 'project-a'],
  },
  expectedVersion: 2,
  hash,
  bytes: new Uint8Array([123, 125]),
})

describe('buildOfficeSnapshotWrite', () => {
  it.each(['public', 'internal', 'confidential'] as const)('preserves %s scope', sensitivity => {
    const input = fixture()
    input.artifact.sensitivity = sensitivity
    const { context, request } = buildOfficeSnapshotWrite(input)
    expect(context).toEqual({
      userId: input.userId, workspaceId: input.artifact.workspaceId,
      assistantKind: 'standard', clearance: sensitivity, writeSensitivity: sensitivity,
      writeCompartments: input.artifact.compartments, writeProjectIds: input.artifact.projectIds,
    })
    expect(request).toEqual({
      path: `/office/anchors/${artifactId}/3-${hash}.json`,
      bytes: input.bytes, mime: 'application/json', sensitivity,
    })
    expect(request.bytes).toBe(input.bytes)
  })

  it('clones all current labels without mutating the input', () => {
    const input = fixture()
    const before = structuredClone(input)
    Object.freeze(input.artifact.compartments)
    Object.freeze(input.artifact.projectIds)
    Object.freeze(input.artifact)
    Object.freeze(input)
    const { context } = buildOfficeSnapshotWrite(input)
    expect(input).toEqual(before)
    expect(context.writeCompartments).not.toBe(input.artifact.compartments)
    expect(context.writeProjectIds).not.toBe(input.artifact.projectIds)
    context.writeCompartments!.push('new')
    context.writeProjectIds!.push('new')
    expect(input).toEqual(before)
  })

  it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, '2', null])(
    'rejects unsafe version %s', version => {
      expect(() => buildOfficeSnapshotWrite({ ...fixture(), expectedVersion: version as number })).toThrow()
    },
  )
  it.each(['', 'a'.repeat(63), 'g'.repeat(64), `${hash}/x`, `${hash}\n`, '../escape'])('rejects hash %j', hash => {
    expect(() => buildOfficeSnapshotWrite({ ...fixture(), hash })).toThrow()
  })
  it.each(['', '../escape', `${artifactId}/x`, `${artifactId}\n`, 'not-a-uuid', artifactId.toUpperCase()])('rejects artifact ID %j', id => {
    const input = fixture()
    input.artifact.id = id
    expect(() => buildOfficeSnapshotWrite(input)).toThrow()
  })
  it('accepts zero, the largest safe next version, and uppercase hex', () => {
    for (const version of [0, Number.MAX_SAFE_INTEGER - 1]) {
      const input = { ...fixture(), expectedVersion: version, hash: hash.toUpperCase() }
      expect(buildOfficeSnapshotWrite(input).request.path).toBe(`/office/anchors/${artifactId}/${version + 1}-${input.hash}.json`)
    }
  })
})

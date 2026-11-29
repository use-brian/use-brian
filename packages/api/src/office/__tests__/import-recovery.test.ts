import { describe, expect, it } from 'vitest'
import { completeSpreadsheetSnapshot, id } from '@use-brian/core/office/__tests__/fixtures.js'
import { remapImportForRecovery } from '../import-recovery.js'

function fixture() {
  const snapshot = structuredClone(completeSpreadsheetSnapshot())
  const extracted = snapshot.resources.map(ref => ({ ref: structuredClone(ref), bytes: new Uint8Array([1, 2, 3]), sourcePart: 'xl/media/image1.png' }))
  const stored = structuredClone(snapshot)
  stored.resources[0]!.id = id(900)
  stored.worksheets[0]!.images[0]!.resourceId = id(900)
  return { snapshot, extracted, stored }
}

describe('immutable native import recovery', () => {
  it('recovers exact admitted resource IDs without mutating any input', () => {
    const f = fixture(), original = structuredClone(f)
    expect(remapImportForRecovery(f.snapshot, f.extracted, f.stored)).toEqual(f.stored)
    expect(f).toEqual(original)
  })

  it('retains original snapshot and accessibility titles after a host rename', () => {
    const f = fixture()
    f.snapshot.title = 'Renamed host'
    f.snapshot.accessibility.title = 'Renamed host'
    const original = structuredClone(f)
    expect(remapImportForRecovery(f.snapshot, f.extracted, f.stored)).toEqual(f.stored)
    expect(f).toEqual(original)
  })

  it('rejects changed canonical content even when resource identity matches', () => {
    const f = fixture()
    f.snapshot.accessibility.description = 'Different content'
    expect(() => remapImportForRecovery(f.snapshot, f.extracted, f.stored)).toThrow('recovery_mismatch')
  })

  it('rejects missing extracted or stored resources', () => {
    const f = fixture()
    expect(() => remapImportForRecovery(f.snapshot, [], f.stored)).toThrow('recovery_mismatch')
    f.stored.resources = []
    expect(() => remapImportForRecovery(f.snapshot, f.extracted, f.stored)).toThrow('recovery_mismatch')
  })

  it.each(['hash', 'mime', 'kind'] as const)('rejects changed resource %s', field => {
    const f = fixture()
    if (field === 'hash') f.stored.resources[0]!.hash = '0'.repeat(64)
    if (field === 'mime') f.stored.resources[0]!.mime = 'image/jpeg'
    if (field === 'kind') f.stored.resources[0]!.kind = 'video'
    expect(() => remapImportForRecovery(f.snapshot, f.extracted, f.stored)).toThrow('recovery_mismatch')
  })

  it('rejects arbitrary host references not backed by extraction', () => {
    const f = fixture()
    f.snapshot.worksheets[0]!.images[0]!.resourceId = id(999)
    expect(() => remapImportForRecovery(f.snapshot, f.extracted, f.stored)).toThrow('recovery_mismatch')
  })

  it('rejects extraction inconsistent with the candidate manifest', () => {
    const f = fixture()
    f.extracted[0]!.ref.hash = '0'.repeat(64)
    expect(() => remapImportForRecovery(f.snapshot, f.extracted, f.stored)).toThrow('recovery_mismatch')
  })
})

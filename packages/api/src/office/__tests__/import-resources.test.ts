import { describe, expect, it } from 'vitest'
import { completeSpreadsheetSnapshot, id } from '@use-brian/core/office/__tests__/fixtures.js'
import { remapSnapshotResources } from '../import-resources.js'

const bytes = new Uint8Array([1, 2, 3])
describe('Imported resource identity admission', () => {
  it('remaps the manifest and its drawing references without mutating source content', () => {
    const source = completeSpreadsheetSnapshot(), original = structuredClone(source)
    const ref = source.resources[0]
    const result = remapSnapshotResources(source, [{ id: id(900), bytes, hash: ref.hash, mime: ref.mime, licence: { name: 'QA' }, embeddingRights: 'allowed' }], [{ ref, bytes, sourcePart: 'xl/media/image1.png' }])
    expect(result.resources[0].id).toBe(id(900))
    expect(result.family === 'spreadsheet' && result.worksheets[0].images[0].resourceId).toBe(id(900))
    expect(source).toEqual(original)
  })
  it('fails closed instead of retaining a package-local ID when admission is missing', () => {
    const source = completeSpreadsheetSnapshot()
    expect(() => remapSnapshotResources(source, [], [{ ref: source.resources[0], bytes, sourcePart: 'xl/media/image1.png' }])).toThrow('admission_incomplete')
  })
})

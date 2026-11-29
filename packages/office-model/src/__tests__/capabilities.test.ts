import { describe, expect, it } from 'vitest'
import { officeCapabilityManifest, preflightOfficeCandidate, validateOfficeCapabilityManifest } from '../capabilities.js'
import { documentFixture, presentationFixture, id } from './fixtures.js'

describe('[COMP:office/capabilities] Office capability and admission contract', () => {
  it('declares every editable path and a reason for every rejection', () => {
    expect(validateOfficeCapabilityManifest()).toEqual([])
    expect(officeCapabilityManifest.capabilities.some((capability) => capability.id === 'animation' && capability.disposition === 'rejected')).toBe(true)
    expect(officeCapabilityManifest.capabilities.filter((capability) => capability.family === 'spreadsheet' && capability.disposition === 'rejected').map((capability) => capability.id)).toEqual(expect.arrayContaining(['spreadsheetChart', 'spreadsheetHyperlink', 'spreadsheetRichText', 'spreadsheetFilter', 'spreadsheetProtection']))
    expect(officeCapabilityManifest.capabilities.filter((capability) => capability.family === 'spreadsheet' && capability.browserAuthoring === 'manual').map((capability) => capability.id)).toEqual(['worksheet', 'cellValue', 'cellFormula', 'rowColumnDimensions', 'worksheetImage'])
    expect(officeCapabilityManifest.capabilities.filter((capability) => (capability.family === 'document' || capability.family === 'shared') && capability.browserAuthoring === 'manual').map((capability) => capability.id)).toEqual(['richText', 'hyperlink', 'table', 'image', 'namedStyles', 'heading', 'nestedList', 'pageSetup', 'pageBreak', 'sectionBreak', 'headerFooter', 'pageNumber'])
    expect(officeCapabilityManifest.capabilities.find((capability) => capability.id === 'chart')?.browserAuthoring).toBe('projection-only')
    expect(officeCapabilityManifest.capabilities.find((capability) => capability.id === 'video')?.browserAuthoring).toBe('projection-only')
    expect(officeCapabilityManifest.capabilities.filter((capability) => capability.disposition === 'editable' && capability.assistantAuthoring === 'command')).toHaveLength(36)
    expect(officeCapabilityManifest.capabilities.find((capability) => capability.id === 'spreadsheetPdf')?.assistantAuthoring).toBe('action-only')
  })

  it.each(['document', 'presentation'] as const)('still requires alt text or an explicit decorative flag for %s images', family => {
    const candidate = family === 'document' ? documentFixture() : presentationFixture()
    candidate.resources.push({ id: id(932), kind: 'image', hash: 'b'.repeat(64), mime: 'image/png', sensitivity: 'internal' })
    const image = { id: id(931), resourceId: id(932), altText: '', decorative: false }
    if (candidate.family === 'document') candidate.sections[0].nodes.push({ ...image, kind: 'image', widthPt: 100, heightPt: 50 })
    else if (candidate.family === 'presentation') {
      candidate.slides[0].objects.push({ ...image, kind: 'image', locked: false, geometry: { xPt: 0, yPt: 0, widthPt: 100, heightPt: 50, rotationDeg: 0 } })
      candidate.slides[0].readingOrder.push(image.id)
    }
    const before = JSON.stringify(candidate), result = preflightOfficeCandidate(candidate)
    expect(result.ok).toBe(false)
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'accessibility.alt_text' }))
    expect(JSON.stringify(candidate)).toBe(before)
  })

  it('returns object-specific missing-resource diagnostics without mutation', () => {
    const candidate = documentFixture()
    candidate.sections[0].nodes.push({ id: id(31), kind: 'image', resourceId: id(32), altText: 'Logo', decorative: false, widthPt: 100, heightPt: 50 })
    const result = preflightOfficeCandidate(candidate)
    expect(result.ok).toBe(false)
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'resource.missing', path: expect.stringContaining('nodes.1') }))
    expect(candidate.resources).toEqual([])
  })
})

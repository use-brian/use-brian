import { describe, expect, it } from 'vitest'
import { importOfficeSpreadsheet } from '../xlsx/index.js'
import { exportOfficePresentation, importOfficePresentation } from '../pptx/index.js'
import { id } from './fixtures.js'
const context = { artifactId: id(900), workspaceId: id(901), templateVersionId: null, title: 'Independent layout', locale: 'en-US', defaultLanguage: 'en-US' }
describe('Independent native layout preservation', () => {
  it('retains custom empty columns beyond the last data cell so images do not shrink', async () => {
    const { default: ExcelJS } = await import('exceljs')
    const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet('Invoice')
    sheet.columns = [24, 12, 16, 18, 20, 22].map(width => ({ width }))
    sheet.getCell('A1').value = 'Fictional invoice'
    const result = await importOfficeSpreadsheet(new Uint8Array(await workbook.xlsx.writeBuffer()), context)
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    if (result.snapshot?.family !== 'spreadsheet') throw new Error('Workbook required')
    expect(result.snapshot.worksheets[0].columnDimensions).toEqual(expect.arrayContaining([{ index: 5, widthChars: 20, hidden: false }, { index: 6, widthChars: 22, hidden: false }]))
  })
  it('retains table cell fills, borders, margins, column widths and row heights in PPTX', async () => {
    const { default: PptxGenJS } = await import('pptxgenjs')
    const pptx = new PptxGenJS(); pptx.layout = 'LAYOUT_WIDE'
    pptx.addSlide().addTable([['Metric', 'Value'], ['Total', '800']].map(row => row.map(text => ({ text }))), { x: 1, y: 1, w: 6, h: 1, colW: [2, 4], rowH: [0.5, 0.5], fill: { color: 'F8FAFC' }, border: { color: '94A3B8', pt: 0.5 }, margin: 6 })
    const result = await importOfficePresentation(new Uint8Array(await pptx.write({ outputType: 'nodebuffer' }) as Buffer), context)
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    if (result.snapshot?.family !== 'presentation') throw new Error('Deck required')
    const table = result.snapshot.slides[0].objects.find(object => object.kind === 'table')
    expect(table?.rows[0].cells[0]).toEqual(expect.objectContaining({ fill: '#F8FAFC', margins: { topPt: 6, rightPt: 6, bottomPt: 6, leftPt: 6 }, borders: expect.objectContaining({ top: { color: '#94A3B8', widthPt: 0.5, style: 'solid' } }) }))
    expect(table?.columnWidthsPt).toEqual([144, 288])
    const exported = await exportOfficePresentation(result.snapshot)
    const { default: JSZip } = await import('jszip')
    const xml = await (await JSZip.loadAsync(exported.bytes)).file('ppt/slides/slide1.xml')!.async('string')
    expect(xml).toContain('val="F8FAFC"')
    expect(xml).toContain('val="94A3B8"')
    expect(xml).toContain('marL="76200"')
    if (!table?.rows[0].cells[0].borders?.top) throw new Error('Imported border required')
    for (const style of ['dotted', 'double'] as const) {
      table.rows[0].cells[0].borders.top.style = style
      const changed = await exportOfficePresentation(result.snapshot)
      const zip = await JSZip.loadAsync(changed.bytes)
      const nativeXml = await zip.file('ppt/slides/slide1.xml')!.async('string')
      expect(nativeXml).toContain(style === 'dotted' ? 'val="dot"' : 'cmpd="dbl"')
      zip.remove('customXml/brian-office.json')
      const reparsed = await importOfficePresentation(await zip.generateAsync({ type: 'nodebuffer' }), context)
      if (reparsed.snapshot?.family !== 'presentation') throw new Error('Reparsed deck required')
      expect(reparsed.snapshot.slides[0].objects.find(object => object.kind === 'table')?.rows[0].cells[0].borders?.top?.style).toBe(style)
    }
  })
})

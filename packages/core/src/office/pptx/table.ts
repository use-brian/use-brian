import type PptxGenJS from 'pptxgenjs'
import type JSZip from 'jszip'
import type { OfficeTableBorder, OfficeTableCell, PresentationObject, PresentationSnapshot } from '@use-brian/office-model'
import { officeXmlDomParser } from '../xml-dom.js'
type Table = Extract<PresentationObject, { kind: 'table' }>
const sides = ['top', 'right', 'bottom', 'left'] as const
const tags = ['a:lnT', 'a:lnR', 'a:lnB', 'a:lnL']
const color = (value: string) => value.replace('#', '')
const borderFor = (table: Table, cell: OfficeTableCell, side: typeof sides[number]) => cell.borders?.[side] ?? table.borders?.[side]
function nativeBorder(border?: OfficeTableBorder): PptxGenJS.BorderProps {
  if (!border) return { color: '888888', pt: 1 }
  return { color: color(border.color), pt: border.widthPt, type: border.style === 'none' ? 'none' : border.style === 'dashed' ? 'dash' : 'solid' }
}
export function presentationTableCellOptions(table: Table, cell: OfficeTableCell): PptxGenJS.TableCellProps {
  const margins = cell.margins ?? table.margins
  return {
    fill: cell.fill ? { color: color(cell.fill) } : undefined,
    align: cell.alignment === 'start' ? 'left' : cell.alignment === 'end' ? 'right' : cell.alignment,
    valign: cell.verticalAlignment,
    margin: margins ? [margins.topPt, margins.rightPt, margins.bottomPt, margins.leftPt] : undefined,
    border: cell.borders || table.borders ? [nativeBorder(borderFor(table, cell, 'top')), nativeBorder(borderFor(table, cell, 'right')), nativeBorder(borderFor(table, cell, 'bottom')), nativeBorder(borderFor(table, cell, 'left'))] : undefined,
    rowspan: cell.rowSpan, colspan: cell.colSpan,
  }
}
/** PptxGenJS exposes only solid/dash/none. Complete the already-generated
 * cell lines with the model's dotted/double variants, without degrading them. */
export async function patchPresentationTableBorders(zip: JSZip, snapshot: PresentationSnapshot): Promise<void> {
  for (const [slideIndex, slide] of snapshot.slides.entries()) {
    const tables = slide.objects.filter((object): object is Table => object.kind === 'table')
    if (!tables.some(table => table.rows.some(row => row.cells.some(cell => sides.some(side => ['dotted', 'double'].includes(borderFor(table, cell, side)?.style ?? '')))))) continue
    const path = `ppt/slides/slide${slideIndex + 1}.xml`, entry = zip.file(path)
    if (!entry) throw new Error('Generated presentation slide is unavailable')
    const document = new (officeXmlDomParser())().parseFromString(await entry.async('string'), 'text/xml')
    const nativeTables = Array.from(document.getElementsByTagName('a:tbl'))
    for (const [tableIndex, table] of tables.entries()) for (const [rowIndex, row] of table.rows.entries()) for (const [cellIndex, cell] of row.cells.entries()) {
      const nativeCell = nativeTables[tableIndex]?.getElementsByTagName('a:tr')[rowIndex]?.getElementsByTagName('a:tc')[cellIndex]
      for (const [sideIndex, side] of sides.entries()) {
        const border = borderFor(table, cell, side)
        if (!border || !['dotted', 'double'].includes(border.style)) continue
        const line = nativeCell?.getElementsByTagName(tags[sideIndex])[0]
        if (!line) throw new Error('Generated presentation table border is unavailable')
        if (border.style === 'double') line.setAttribute('cmpd', 'dbl')
        let dash = line.getElementsByTagName('a:prstDash')[0]
        if (!dash) { dash = document.createElementNS('http://schemas.openxmlformats.org/drawingml/2006/main', 'a:prstDash', undefined); line.appendChild(dash) }
        dash.setAttribute('val', border.style === 'dotted' ? 'dot' : 'solid')
      }
    }
    zip.file(path, document.documentElement.outerHTML)
  }
}

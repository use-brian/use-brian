import { describe, expect, it } from 'vitest'
import { officeExportName } from '../export-name.js'
describe('Office export filenames', () => {
  it('keeps a human title and the actual native extension', () => { expect(officeExportName('QA Download Invoice', 1, 'xlsx')).toBe('QA Download Invoice-v1.xlsx') })
  it('removes path/control/bidi characters while retaining ordinary Unicode', () => { expect(officeExportName('報告 / Q1\\Invoice:\u202e\n', 2, 'pdf')).toBe('報告 Q1 Invoice-v2.pdf') })
  it('uses a bounded safe fallback', () => { expect(officeExportName(' ... ', 1, 'docx')).toBe('Office export-v1.docx'); expect(officeExportName('x'.repeat(1000), 1, 'pptx').length).toBeLessThan(140) })
  it('does not accept an arbitrary suffix or provisional version', () => { expect(() => officeExportName('x', 1, '../x')).toThrow(); expect(() => officeExportName('x', 0, 'pdf')).toThrow() })
})

import { describe, expect, it } from 'vitest'
import type { SpreadsheetCell } from '../model.js'
import { spreadsheetCellDisplayValue } from '../spreadsheet.js'
import { id } from './fixtures.js'

const numericCell = (value: number, numberFormat: string): SpreadsheetCell => ({
  id: id(200), address: 'A1', valueType: 'number', value, numberFormat, style: {}, locked: false,
})

describe('[COMP:office/spreadsheet-model] Canonical spreadsheet display', () => {
  it('preserves an independently authored XLSX unquoted currency prefix', () => {
    expect(spreadsheetCellDisplayValue(numericCell(800, '$#,##0.00'))).toBe('$800.00')
  })

  it.each([
    [1234.5, '$#,##0.00', '$1,234.50'],
    [800, '"USD "#,##0.00', 'USD 800.00'],
    [800, '\\$#,##0.00', '$800.00'],
    [800, '#,##0.00\\€', '800.00€'],
    [800, '[$$-409]#,##0.00', '$800.00'],
    [800, '[$€-407]#,##0.00', '€800.00'],
    [800, '[$USD-409] #,##0.00', 'USD 800.00'],
    [42, '000000', '000042'],
    [123456789, '000-00-0000', '123-45-6789'],
    [1.2, '0.00', '1.20'],
    [1.25, '0.##', '1.25'],
    [800, '$#,##0.00;[Red]($#,##0.00);"-"', '$800.00'],
    [-800, '$#,##0.00;[Red]($#,##0.00);"-"', '($800.00)'],
    [0, '$#,##0.00;[Red]($#,##0.00);"-"', '-'],
    [-5, '0.00', '-5.00'],
    [-5, '0;[Red](0)', '(5)'],
    [0, '0;[Red](0)', '0'],
    [0, '0;-0;;@', ''],
    [150, '[>=100]0" large";[<0]0" negative";0" small"', '150 large'],
    [-5, '[>=100]0" large";[<0]0" negative";0" small"', '5 negative'],
    [5, '[>=100]0" large";[<0]0" negative";0" small"', '5 small'],
    [0.125, '0.0%', '12.5%'],
    [0.125, '0.0"%"', '0.1%'],
    [0.125, '0.0\\%', '0.1%'],
    [0.125, '0.0%;(0.0%);"zero"', '12.5%'],
    [-0.125, '0.0%;(0.0%);"zero"', '(12.5%)'],
    [0, '0.0%;(0.0%);"zero"', 'zero'],
    [1234567, '0.0,," million"', '1.2 million'],
    [1234, '0.00E+00', '1.23E+03'],
    [1.25, '# ?/?', '1 1/4'],
  ] as const)('formats %s with %s as %s', (value, format, expected) => {
    expect(spreadsheetCellDisplayValue(numericCell(value, format))).toBe(expected)
  })

  it.each([
    [1, 'yyyy-mm-dd', '1900-01-01'],
    [59, 'yyyy-mm-dd', '1900-02-28'],
    [60, 'yyyy-mm-dd', '1900-02-29'],
    [61, 'yyyy-mm-dd', '1900-03-01'],
    [46239, 'yyyy-mm-dd', '2026-08-05'],
    [46239, 'dd/mm/yyyy', '05/08/2026'],
    [46239, 'd-mmm-yy', '5-Aug-26'],
    [46239.5, 'yyyy-mm-dd hh:mm', '2026-08-05 12:00'],
    [1.5, '[h]:mm', '36:00'],
    [0.5, 'h:mm AM/PM', '12:00 PM'],
  ] as const)('honors date/time tokens for serial %s with %s', (value, format, expected) => {
    expect(spreadsheetCellDisplayValue(numericCell(value, format))).toBe(expected)
  })

  it.each([
    ['2026-08-05T00:00:00.000Z', 'yyyy-mm-dd', '2026-08-05'],
    ['2026-08-05T00:00:00.000Z', 'dd/mm/yyyy', '05/08/2026'],
    ['2026-08-05T12:34:00.000Z', 'yyyy-mm-dd hh:mm', '2026-08-05 12:34'],
    ['1900-01-01T00:00:00.000Z', 'yyyy-mm-dd', '1900-01-01'],
    ['1900-02-28T00:00:00.000Z', 'yyyy-mm-dd', '1900-02-28'],
    ['1900-03-01T00:00:00.000Z', 'yyyy-mm-dd', '1900-03-01'],
    ['2026-08-05T00:00:00.000Z', undefined, '05 Aug 2026'],
    ['not-a-date', 'yyyy-mm-dd', 'not-a-date'],
    ['2026-08-05T00:00:00.000Z', '"unterminated', '2026-08-05T00:00:00.000Z'],
  ] as const)('formats canonical UTC date %s with %s', (value, numberFormat, expected) => {
    expect(spreadsheetCellDisplayValue({ ...numericCell(0, ''), valueType: 'date', value, numberFormat })).toBe(expected)
  })

  it.each(['"unterminated', '[unterminated', '0;0;0;@;0', 'invalid', '0'.repeat(256)])('safely falls back for malformed/oversized format %s', format => {
    expect(spreadsheetCellDisplayValue(numericCell(800, format))).toBe('800')
  })

  it.each([
    ['00123', 'string', '00123'],
    ['800', 'number', '800'], // Never coerce even an unvalidated mismatched cell.
    [true, 'boolean', 'TRUE'],
    [false, 'boolean', 'FALSE'],
    [null, 'blank', ''],
  ] as const)('does not coerce scalar %s', (value, valueType, expected) => {
    const cell = { ...numericCell(0, '$00000.00'), value, valueType }
    const before = structuredClone(cell)
    expect(spreadsheetCellDisplayValue(cell)).toBe(expected)
    expect(cell).toEqual(before)
  })

  it('formats only the cached formula result without evaluating or mutating readback', () => {
    const cell: SpreadsheetCell = { ...numericCell(999, '$#,##0.00'), formula: 'SUM(B1:B2)', calculatedValue: 800 }
    const before = structuredClone(cell)
    expect(spreadsheetCellDisplayValue(cell)).toBe('$800.00')
    expect(cell).toEqual(before)
    expect(spreadsheetCellDisplayValue({ ...cell, calculatedValue: '00800' })).toBe('00800')
    expect(spreadsheetCellDisplayValue({ ...cell, calculatedValue: null })).toBe('')
    expect(spreadsheetCellDisplayValue({ ...cell, calculatedValue: undefined })).toBe('')
    expect(spreadsheetCellDisplayValue({ ...cell, error: '#DIV/0!' })).toBe('#DIV/0!')
  })

  it('retains raw unformatted and nonfinite numbers without invoking the formatter', () => {
    expect(spreadsheetCellDisplayValue({ ...numericCell(12.345, ''), numberFormat: undefined })).toBe('12.345')
    expect(spreadsheetCellDisplayValue(numericCell(Infinity, '0.00'))).toBe('Infinity')
    expect(spreadsheetCellDisplayValue(numericCell(NaN, '0.00'))).toBe('NaN')
  })
})

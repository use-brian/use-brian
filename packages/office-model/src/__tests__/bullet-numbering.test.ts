import { describe, expect, it } from 'vitest'
import { OfficeNumberingSchema } from '../model.js'
import { officeNumberLabel } from '../numbering.js'
const base = { listId: '00000000-0000-4000-8000-000000000001', start: 1 }
describe('Bounded native bullet numbering', () => {
  it.each(['●', '○', '■', '•'])('admits the supported marker %s without an ordinal substitution', pattern => {
    const result = OfficeNumberingSchema.parse({ ...base, format: 'bullet', pattern })
    expect(officeNumberLabel(result, 12)).toBe(pattern)
  })
  it.each([{ format: 'bullet', pattern: '%1.' }, { format: 'bullet', pattern: '<script>' }, { format: 'decimal', pattern: '●' }, { format: 'bullet', pattern: 'arbitrary text' }])('rejects incompatible or unadmitted definitions: %j', definition => {
    expect(OfficeNumberingSchema.safeParse({ ...base, ...definition }).success).toBe(false)
  })
})

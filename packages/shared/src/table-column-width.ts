/** Page simple-table widths are stored as whole CSS pixels. */
export const TABLE_MIN_COLUMN_WIDTH = 80
export const TABLE_MAX_COLUMN_WIDTH = 2000

export function tableColumnWidth(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) &&
    value >= TABLE_MIN_COLUMN_WIDTH && value <= TABLE_MAX_COLUMN_WIDTH
    ? value
    : null
}

/** Page simple-table widths are stored as whole CSS pixels. */
export const TABLE_MIN_COLUMN_WIDTH = 44
/** Keep unmeasured columns in partially sized tables at their original width. */
export const TABLE_DEFAULT_COLUMN_WIDTH = 80
export const TABLE_MAX_COLUMN_WIDTH = 2000

export function tableColumnWidth(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) &&
    value >= TABLE_MIN_COLUMN_WIDTH && value <= TABLE_MAX_COLUMN_WIDTH
    ? value
    : null
}

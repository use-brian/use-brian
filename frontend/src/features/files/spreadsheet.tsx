import { copy } from '@/messages'
import { Button, Input, Picker } from '@/components'
import type { Sheet } from './model'

export function sheet(n: number): Sheet {
  return { name: copy.sheet + n, rows: Array.from({ length: 10 }, () => Array(6).fill(null)) }
}

function column(n: number): string {
  return (n < 26 ? '' : column(Math.floor(n / 26) - 1)) + String.fromCharCode(65 + (n % 26))
}
export function grid(
  sheets: Sheet[],
  tab: number,
  offset: number,
  redraw: (tab: number, edited: boolean, start?: number) => void,
  disabled: boolean,
) {
  const current = sheets[tab]
  const rows = current.rows
  const width = Math.max(1, ...rows.map((row) => row.length))
  // Avoid allocating millions of inputs for sparse sheets created by workflows.
  const size = 50
  const visible = rows.slice(offset, offset + size)
  return (
    <div key={tab + '-' + offset}>
      <div className="bar">
        <Picker
          label={copy.worksheet}
          value={String(tab)}
          disabled={disabled}
          options={sheets.map((s, i) => ({ value: String(i), label: s.name }))}
          onChange={(v) => redraw(Number(v), false)}
        />
        <Input
          aria-label={copy.sheetName}
          maxLength={31}
          defaultValue={current.name}
          onChange={(e) => {
            current.name = e.target.value
            redraw(tab, true, offset)
          }}
        />
        <Button
          disabled={sheets.length >= 50}
          onClick={() => {
            sheets.push(sheet(sheets.length + 1))
            redraw(sheets.length - 1, true)
          }}
        >
          {copy.addSheet}
        </Button>
        <Button
          disabled={rows.length >= 10000}
          onClick={() => {
            rows.push(Array(width).fill(null))
            redraw(tab, true, Math.floor((rows.length - 1) / size) * size)
          }}
        >
          {copy.row}
        </Button>
        <Button
          disabled={width >= 256}
          onClick={() => {
            if (!rows.length) rows.push([])
            rows[0][width] = null
            redraw(tab, true, offset)
          }}
        >
          {copy.column}
        </Button>
      </div>
      {rows.length > size && (
        <div className="bar">
          <Button disabled={!offset} onClick={() => redraw(tab, false, offset - size)}>
            {copy.previous}
          </Button>
          <span>
            {copy.rows} {offset + 1}–{offset + visible.length} {copy.of} {rows.length}
          </span>
          <Button
            disabled={offset + size >= rows.length}
            onClick={() => redraw(tab, false, offset + size)}
          >
            {copy.next}
          </Button>
        </div>
      )}
      <div className="grid">
        <table>
          <thead>
            <tr>
              <th aria-label={copy.rowHeader} />
              {Array.from({ length: width }, (_, i) => (
                <th key={i}>{column(i)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.map((row, i) => (
              <tr key={i}>
                <th>{offset + i + 1}</th>
                {Array.from({ length: width }, (_, j) => (
                  <td key={j}>
                    <Input
                      aria-label={column(j) + (offset + i + 1)}
                      defaultValue={String(row[j] ?? '')}
                      onChange={(e) => {
                        const v = e.target.value
                        row[j] =
                          v === ''
                            ? null
                            : /^-?(0|[1-9]\\d*)(\\.\\d+)?$/.test(v) &&
                                Math.abs(Number(v)) <= Number.MAX_SAFE_INTEGER
                              ? Number(v)
                              : v
                      }}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

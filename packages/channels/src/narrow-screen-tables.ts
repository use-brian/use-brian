// ── Tables → vertical key-value list ─────────────────────────
//
// Input:
//   | Model | Speed |
//   |---|---|
//   | A | fast |
// Output:
//   **Model:** A
//   **Speed:** fast
export function convertTables(text: string, channel: 'discord' | 'msteams' | 'telegram' | 'whatsapp'): string {
  const bold = channel === 'whatsapp' ? '*' : '**'
  const keepEmptyCells = channel === 'telegram'
  const preserveEmptyTable = channel === 'discord' || channel === 'msteams'
  const tableRegex = /(?:^[ \t]*\|.+\|[ \t]*$\n?)+/gm
  return text.replace(tableRegex, (block) => {
    const lines = block.trim().split('\n').map((l) => l.trim())
    if (lines.length < 2) return block

    const headers = parsePipeRow(lines[0], keepEmptyCells)
    if (headers.length === 0) return block

    // A separator row (`|---|---|`) marks line 1 as the divider, data from 2.
    const dataStart = lines[1].match(/^\|[\s:*-]+\|/) ? 2 : 1
    const rows: string[] = []
    for (let i = dataStart; i < lines.length; i++) {
      const cells = parsePipeRow(lines[i], keepEmptyCells)
      if (cells.length === 0) continue
      if (cells.every((c) => /^[\s:*-]*$/.test(c))) continue
      const parts: string[] = []
      for (let j = 0; j < headers.length && j < cells.length; j++) {
        parts.push(`${bold}${headers[j]}:${bold} ${cells[j]}`)
      }
      rows.push(parts.join('\n'))
    }
    if (rows.length === 0 && preserveEmptyTable) return block
    return rows.join('\n\n') + '\n'
  })
}

function parsePipeRow(line: string, keepEmptyCells: boolean): string[] {
  const stripped = line.replace(/^\||\|$/g, '')
  const cells = stripped.split('|').map((c) => c.trim())
  return keepEmptyCells ? cells : cells.filter((c) => c.length > 0)
}

import { describe, expect, it } from 'vitest'
import { markdownToDiscord } from '../discord/markdown.js'
import { markdownToTeams } from '../msteams/markdown.js'
import { markdownToTelegramHTML, stripMarkdown } from '../telegram/markdown.js'
import { markdownToWhatsApp } from '../whatsapp/formatter.js'

const uneven = '| | B | C |\n|---|---|---|\n| a | | c | extra |\n| short |'
const emptyHeader = '| |\n| value |'
const dividers = '| A | B |\n|---|---|\n|:---|---:|'
const compactMarkdown = '**B:** a\n**C:** c\n\n**B:** short\n'

describe.each([
  ['Discord', markdownToDiscord, compactMarkdown, emptyHeader, dividers],
  ['Teams', markdownToTeams, compactMarkdown, emptyHeader, dividers],
  ['WhatsApp', markdownToWhatsApp, '*B:* a\n*C:* c\n\n*B:* short\n', emptyHeader, '\n'],
  ['Telegram HTML', markdownToTelegramHTML, '<b>:</b> a\n<b>B:</b> \n<b>C:</b> c\n\n<b>:</b> short\n', '<b>:</b> value\n', '\n'],
  ['Telegram plain text', stripMarkdown, ': a\nB: \nC: c\n\n: short\n', ': value\n', '\n'],
] as const)('%s table formatting', (_, format, expectedRows, expectedHeader, expectedDividers) => {
  it('pairs headers and cells across empty columns and uneven row widths', () => {
    expect(format(uneven)).toBe(expectedRows)
  })

  it('handles an entirely empty header row', () => {
    expect(format(emptyHeader)).toBe(expectedHeader)
  })

  it('handles a header followed only by dividers', () => {
    expect(format(dividers)).toBe(expectedDividers)
  })
})

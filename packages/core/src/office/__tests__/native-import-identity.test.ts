import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { OfficeArtifactSnapshotSchema } from '@use-brian/office-model'
import { exportOfficeDocument, importOfficeDocument, reparseOfficeDocument } from '../docx/index.js'
import { exportOfficePresentation, importOfficePresentation, reparseOfficePresentation } from '../pptx/index.js'
import { exportOfficeSpreadsheet, importOfficeSpreadsheet, reparseOfficeSpreadsheet } from '../xlsx/index.js'
import { documentSnapshot, templateBundle, completeSpreadsheetSnapshot, id } from './fixtures.js'

const cases = [
  { name: 'DOCX', prepare: async () => { const source = documentSnapshot(); return { source, bytes: (await exportOfficeDocument(source)).bytes } }, importNative: importOfficeDocument, reparse: reparseOfficeDocument },
  { name: 'PPTX', prepare: async () => { const source = templateBundle('presentation').snapshot; if (source.family !== 'presentation') throw new Error('Presentation fixture required'); return { source, bytes: (await exportOfficePresentation(source)).bytes } }, importNative: importOfficePresentation, reparse: reparseOfficePresentation },
  { name: 'XLSX', prepare: async () => { const source = completeSpreadsheetSnapshot(); source.resources = []; source.worksheets[0].images = []; return { source, bytes: (await exportOfficeSpreadsheet(source)).bytes } }, importNative: importOfficeSpreadsheet, reparse: reparseOfficeSpreadsheet },
]
const destination = { artifactId: id(900), workspaceId: id(901), templateVersionId: id(902), title: 'Reopened source', locale: 'ja-JP', defaultLanguage: 'ja-JP' }

it('extracts hash-matched embedded media from canonical files for fresh host admission', async () => {
  const source = completeSpreadsheetSnapshot()
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  source.resources[0].hash = createHash('sha256').update(png).digest('hex')
  const bytes = (await exportOfficeSpreadsheet(source, async () => ({ bytes: png, mime: 'image/png' }))).bytes
  const imported = await importOfficeSpreadsheet(bytes, destination)
  expect(imported.ok, JSON.stringify(imported.diagnostics)).toBe(true)
  expect(imported.resources).toHaveLength(1)
  expect(imported.resources[0].ref).toEqual(source.resources[0])
  expect(Buffer.from(imported.resources[0].bytes)).toEqual(png)
  expect(imported.snapshot?.workspaceId).toBe(destination.workspaceId)
})

describe.each(cases)('$name canonical import identity', ({ prepare, importNative, reparse }) => {
  it('adopts the host destination without changing content, formatting, formulas, notes or source culture', async () => {
    const { source, bytes } = await prepare()
    const result = await importNative(bytes, destination)
    expect(result.diagnostics).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.snapshot).toEqual({ ...source, artifactId: destination.artifactId, workspaceId: destination.workspaceId, templateVersionId: destination.templateVersionId, title: destination.title, accessibility: { ...source.accessibility, title: destination.title } })
    // Native release validation reparses the source, not a newly imported copy.
    expect((await reparse(bytes)).snapshot).toEqual(source)
  })

  it('canonicalizes foreign OOXML before its immutable hash and live-room publication', async () => {
    const { bytes } = await prepare()
    const { default: JSZip } = await import('jszip')
    const zip = await JSZip.loadAsync(bytes)
    zip.remove('customXml/brian-office.json')
    const result = await importNative(await zip.generateAsync({ type: 'nodebuffer' }), destination)
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    expect(JSON.stringify(result.snapshot)).toBe(JSON.stringify(OfficeArtifactSnapshotSchema.parse(result.snapshot)))
  })

  it('does not let a valid embedded source identity hide an invalid host destination', async () => {
    const { bytes } = await prepare()
    expect((await importNative(bytes, { ...destination, artifactId: 'invalid-host-id' })).ok).toBe(false)
  })
})

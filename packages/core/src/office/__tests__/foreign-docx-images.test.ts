import { beforeAll, describe, expect, it } from 'vitest'
import { exportOfficeDocument, importOfficeDocument } from '../docx/index.js'
import { id } from './fixtures.js'
let bytes: Uint8Array, mixed: Uint8Array, centered: Uint8Array
const context = { artifactId: id(900), workspaceId: id(901), templateVersionId: null, title: 'Foreign source', locale: 'en-US', defaultLanguage: 'en-US' }
beforeAll(async () => {
  const { Document, Packer, Paragraph, ImageRun, TextRun } = await import('docx')
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const image = () => new ImageRun({ type: 'png', data: png, transformation: { width: 80, height: 20 }, altText: { title: 'QA logo', description: 'Fictional QA logo', name: 'QA logo' } })
  bytes = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph({ children: [image()] }), new Paragraph({ text: 'Keep this bullet', bullet: { level: 0 } })] }] }))
  centered = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph({ alignment: 'center', children: [image()] })] }] }))
  mixed = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph({ children: [new TextRun('Text beside an inline image'), image()] })] }] }))
})
describe('Foreign Word image and bullet preservation', () => {
  it('retains a standalone body image, actual bytes, alt text and native dimensions', async () => {
    const result = await importOfficeDocument(bytes, context)
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    expect(result.snapshot?.family).toBe('document')
    if (result.snapshot?.family !== 'document') throw new Error('Document required')
    expect(result.snapshot.sections[0].nodes[0]).toEqual(expect.objectContaining({ kind: 'image', altText: 'Fictional QA logo', widthPt: 60, heightPt: 15, alignment: 'start' }))
    expect(result.resources).toHaveLength(1)
    expect(result.resources[0].bytes.byteLength).toBeGreaterThan(0)
  })
  it('preserves image paragraph alignment in the model, layout and native export', async () => {
    const result = await importOfficeDocument(centered, context)
    if (result.snapshot?.family !== 'document') throw new Error('Document required')
    expect(result.snapshot.sections[0].nodes[0]).toEqual(expect.objectContaining({ kind: 'image', alignment: 'center' }))
    const { layoutOfficeArtifact } = await import('@use-brian/office-renderer')
    const image = layoutOfficeArtifact(result.snapshot).pages[0].primitives.find(primitive => primitive.kind === 'image')
    const page = result.snapshot.sections[0].page
    expect(image?.xPt).toBe(page.marginLeftPt + (page.widthPt - page.marginLeftPt - page.marginRightPt - 60) / 2)
    const exported = await exportOfficeDocument(result.snapshot, async () => ({ bytes: result.resources[0].bytes, mime: 'image/png' }))
    const { default: JSZip } = await import('jszip')
    expect(await (await JSZip.loadAsync(exported.bytes)).file('word/document.xml')!.async('string')).toContain('<w:jc w:val="center"')
  })
  it('preserves an admitted flat bullet as native paragraph numbering', async () => {
    const result = await importOfficeDocument(bytes, context)
    if (result.snapshot?.family !== 'document') throw new Error('Document required')
    const paragraph = result.snapshot.sections[0].nodes.find(node => node.kind === 'paragraph')
    expect(paragraph?.numbering).toEqual(expect.objectContaining({ format: 'bullet', pattern: '●' }))
  })
  it('refuses mixed inline-image layout rather than silently dropping or moving it', async () => {
    const result = await importOfficeDocument(mixed, context)
    expect(result.ok).toBe(false)
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'docx.image.layout', severity: 'error' }))
  })
})

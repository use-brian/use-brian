import { createHash } from 'node:crypto'
import { convertToPdfWithLibreOffice } from '@use-brian/core/files/libreoffice.js'

/** A PDF extension with a generic MIME also needs a PDF version header. */
export function isGenericPdf(mime: string, bytes: Uint8Array | null): boolean {
  const type = mime.split(';', 1)[0]!.trim().toLowerCase()
  return (type === '' || type === 'application/octet-stream') && bytes !== null
    && /^%PDF-\d\.\d$/.test(Buffer.from(bytes.subarray(0, 8)).toString('latin1'))
}

export function createAttachmentPdfRenderer(convertPdf = convertToPdfWithLibreOffice) {
  // A viewer renews its byte lease every ~25s. Reuse the rendition while it
  // is being read, bounded to four files of at most 8 MiB and one minute idle.
  const rendered = new Map<string, { bytes: Buffer; expiry: NodeJS.Timeout }>()
  return async function renderPdf(workspaceId: string, input: Uint8Array, extension: string): Promise<Buffer> {
    const key = `${workspaceId}:${extension}:${createHash('sha256').update(input).digest('hex')}`
    const cached = rendered.get(key)
    if (cached) {
      cached.expiry.refresh()
      return cached.bytes
    }
    const bytes = Buffer.from(await convertPdf(input, { inputName: `attachment.${extension}`, tempPrefix: 'brian-attachment-pdf-' }))
    const concurrent = rendered.get(key)
    if (concurrent) return concurrent.bytes
    if (bytes.length <= 8 * 1024 * 1024) {
      if (rendered.size >= 4) {
        const oldest = rendered.keys().next().value!
        clearTimeout(rendered.get(oldest)!.expiry)
        rendered.delete(oldest)
      }
      const expiry = setTimeout(() => rendered.delete(key), 60_000).unref()
      rendered.set(key, { bytes, expiry })
    }
    return bytes
  }
}

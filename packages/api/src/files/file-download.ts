import type { FileDownloadTicket } from '@use-brian/core/workspace-files/api.js'

export const FILE_DOWNLOAD_TTL_SEC = 60
// FFmpeg can seek in the private input after the public attachment ticket has
// expired. The source capability stays inside the encrypted export grant.
export const AUDIO_EXPORT_SOURCE_TTL_SEC = 15 * 60

export type PrepareAudioDownload = (source: FileDownloadTicket) => FileDownloadTicket

/** Keep the original name while removing path separators and control characters. */
export function safeDownloadName(name: string): string {
  const clean = Buffer.from(name, 'utf8').toString('utf8').replace(/[\p{Cc}\\/]/gu, '_').trim()
  return !clean || clean === '.' || clean === '..' ? 'file' : clean
}

/** RFC 6266 attachment with an ASCII fallback and the original UTF-8 name. */
export function downloadDisposition(name: string): string {
  const filename = safeDownloadName(name)
  const fallback = filename.replace(/[^\x20-\x7e]|["%]/g, '_')
  const utf8 = encodeURIComponent(filename).replace(/['()*]/g, char =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${fallback}"; filename*=UTF-8''${utf8}`
}

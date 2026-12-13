/** Short-lived audio export tickets and delivery. [COMP:recordings/download] */
import { spawn } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { extname } from 'node:path'
import { Router, type Response } from 'express'
import { z } from 'zod'
import type { FileDownloadTicket } from '@use-brian/core/workspace-files/api.js'
import { downloadDisposition, FILE_DOWNLOAD_TTL_SEC, safeDownloadName, type PrepareAudioDownload } from '../files/file-download.js'

const AUDIENCE = 'recording-audio-download:v1'
const MAX_TOKEN_LENGTH = 8192
const NONCE_LENGTH = 12
const TAG_LENGTH = 16
const EXPORT_START_TIMEOUT_MS = 60_000
const EXPORT_TIMEOUT_MS = 15 * 60_000
const MAX_ACTIVE_EXPORTS = 2
const INPUT_DEMUXERS = 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,asf,flv,mpeg,mpegts,ogg,wav,mp3,aac,flac'

const grantSchema = z.object({ source: z.string(), fileName: z.string(), expires: z.number().int() }).strict()
type AudioGrant = z.infer<typeof grantSchema>

function isRemoteSource(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
  } catch {
    return false
  }
}

function audioFileName(sourceName: string): string {
  const name = safeDownloadName(sourceName)
  const extension = extname(name)
  const base = extension ? name.slice(0, -extension.length) : name
  return `${safeDownloadName(base)}.m4a`
}

function createGrantCryptography(secret: string) {
  if (!secret) throw new Error('Audio download signing secret is unavailable')
  const key = createHmac('sha256', secret).update(AUDIENCE).digest()

  return {
    encrypt(grant: AudioGrant): string {
      const nonce = randomBytes(NONCE_LENGTH)
      const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_LENGTH })
      const payload = Buffer.concat([cipher.update(JSON.stringify(grant), 'utf8'), cipher.final()])
      const token = Buffer.concat([nonce, cipher.getAuthTag(), payload]).toString('base64url')
      if (token.length > MAX_TOKEN_LENGTH) throw new Error('Audio download ticket exceeds its transfer limit')
      return token
    },
    decrypt(token: unknown): AudioGrant | null {
      if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH || !/^[A-Za-z0-9_-]+$/.test(token)) return null
      const bytes = Buffer.from(token, 'base64url')
      // Require a canonical encoding so a modified final character cannot be
      // accepted just because its unused bits decode to the same bytes.
      if (bytes.length <= NONCE_LENGTH + TAG_LENGTH || bytes.toString('base64url') !== token) return null
      const nonce = bytes.subarray(0, NONCE_LENGTH)
      const tag = bytes.subarray(NONCE_LENGTH, NONCE_LENGTH + TAG_LENGTH)

      try {
        const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_LENGTH })
        decipher.setAuthTag(tag)
        const plaintext = Buffer.concat([decipher.update(bytes.subarray(NONCE_LENGTH + TAG_LENGTH)), decipher.final()])
        const parsed = grantSchema.safeParse(JSON.parse(plaintext.toString('utf8')))
        if (!parsed.success || parsed.data.expires <= Date.now() || !isRemoteSource(parsed.data.source)) return null
        return parsed.data
      } catch {
        return null
      }
    },
  }
}

function writeExportFailure(res: Response, status: number, code: string): void {
  if (res.destroyed) return
  if (res.headersSent) {
    // A partial attachment must fail in the browser rather than appear to be
    // a completed download or contain a JSON error at the end of the audio.
    res.destroy()
    return
  }
  res.status(status).json({ error: code })
}

async function streamAudio(grant: AudioGrant, res: Response): Promise<void> {
  const child = spawn('ffmpeg', [
    '-v', 'error', '-nostdin', '-xerror',
    '-protocol_whitelist', 'http,https,tcp,tls', '-format_whitelist', INPUT_DEMUXERS,
    '-rw_timeout', '30000000', '-i', grant.source,
    // MOV external data references are disabled by default. Do not enable
    // them, and never allow playlist, concat or other external demuxers.
    '-map', '0:a:0', '-map_metadata', '-1', '-map_chapters', '-1', '-vn', '-sn', '-dn',
    '-c:a', 'aac', '-b:a', '160k', '-abort_on', 'empty_output',
    '-movflags', '+delay_moov+default_base_moof', '-frag_duration', '1000000', '-f', 'mp4', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  let launchFailed = false
  let stderr = ''
  child.on('error', () => { launchFailed = true })
  child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-8192) })
  // Do not reject on spawn errors before the stdout consumer settles.
  const exited = new Promise<number | null>(resolve => child.once('close', resolve))
  const controller = new AbortController()
  let timedOut = false

  const cancelExport = () => {
    controller.abort()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  const timeoutExport = () => {
    timedOut = true
    cancelExport()
  }
  const startupTimer = setTimeout(timeoutExport, EXPORT_START_TIMEOUT_MS)
  const runtimeTimer = setTimeout(timeoutExport, EXPORT_TIMEOUT_MS)
  res.once('close', cancelExport)
  if (res.destroyed) cancelExport()

  try {
    for await (const chunk of child.stdout) {
      if (controller.signal.aborted) break
      if (!res.headersSent) {
        clearTimeout(startupTimer)
        res.setHeader('Content-Type', 'audio/mp4')
        res.setHeader('Content-Disposition', downloadDisposition(grant.fileName))
      }
      if (!res.write(chunk)) await once(res, 'drain', { signal: controller.signal })
    }
    if (await exited === 0 && res.headersSent && !controller.signal.aborted) {
      res.end()
      return
    }
  } catch {
    // Failed pipe, aborted drain or client disconnect. Never log a provider
    // failure, since FFmpeg diagnostics may contain the signed source URL.
  } finally {
    clearTimeout(startupTimer)
    clearTimeout(runtimeTimer)
    res.off('close', cancelExport)
    cancelExport()
    await exited
  }

  if (timedOut) return writeExportFailure(res, 504, 'recording_audio_timed_out')
  if (launchFailed) return writeExportFailure(res, 503, 'recording_audio_tools_unavailable')
  if (/stream map .*matches no streams|does not contain any stream/i.test(stderr)) {
    return writeExportFailure(res, 422, 'recording_has_no_audio')
  }
  return writeExportFailure(res, 502, 'recording_audio_export_failed')
}

export function createAudioDownloadService({ apiUrl, signingSecret }: { apiUrl: string; signingSecret: string }): {
  router: Router
  ticket: PrepareAudioDownload
} {
  const grants = createGrantCryptography(signingSecret)
  const router = Router()
  let activeExports = 0

  router.get('/audio', async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const grant = grants.decrypt(req.query.ticket)
    if (!grant) return void res.status(404).json({ error: 'recording_audio_ticket_unavailable' })
    // Express implicitly handles HEAD through GET. A metadata read should not
    // launch an audio extraction or consume an export slot.
    if (req.method === 'HEAD') return void res.status(405).end()
    if (activeExports >= MAX_ACTIVE_EXPORTS) {
      res.setHeader('Retry-After', '5')
      return void res.status(503).json({ error: 'recording_audio_export_busy' })
    }

    activeExports += 1
    try {
      await streamAudio(grant, res)
    } catch {
      writeExportFailure(res, 503, 'recording_audio_tools_unavailable')
    } finally {
      activeExports -= 1
    }
  })

  return {
    router,
    ticket(source: FileDownloadTicket) {
      const now = Date.now()
      const expires = Math.min(Date.parse(source.expiresAt), now + FILE_DOWNLOAD_TTL_SEC * 1000)
      if (!Number.isSafeInteger(expires) || expires <= now || !isRemoteSource(source.url)) {
        throw new Error('Audio download source is unavailable')
      }
      const fileName = audioFileName(source.fileName)
      const url = new URL('/api/recording-downloads/audio', apiUrl)
      url.searchParams.set('ticket', grants.encrypt({ source: source.url, fileName, expires }))
      return { url: url.toString(), expiresAt: new Date(expires).toISOString(), fileName }
    },
  }
}

/** [COMP:recordings/download] Encrypted export tickets and the actual audio delivered over HTTP. */
import { execFile, spawnSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { get, type ClientRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import express from 'express'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { createAudioDownloadService } from '../audio-download.js'

const ffmpeg = promisify(execFile)
const ffmpegInstalled = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0
const ROOT = '/api/recording-downloads/audio'
const SIGNING_SECRET = 'test only: recording download secret'
const SOURCE = 'https://files.example.invalid/original.webm?X-Signature=private-storage-grant'
const expiry = (ms = 900_000) => new Date(Date.now() + ms).toISOString()

function signedExpiry(origin = 'https://api.example.invalid', signingSecret = SIGNING_SECRET) {
  const app = express()
  const service = createAudioDownloadService({ apiUrl: origin, signingSecret })
  app.use('/api/recording-downloads', service.router)
  return { app, service }
}

describe('[COMP:recordings/download] audio-only attachment tickets', () => {
  it('hides the upstream capability and preserves a shorter source expiry', () => {
    const { service } = signedExpiry()
    const expiresAt = expiry(12_500)
    const ticket = service.ticket({ url: SOURCE, expiresAt, fileName: '会議 2026.12.13.webm' })
    const url = new URL(ticket.url)
    expect(url.origin + url.pathname).toBe('https://api.example.invalid' + ROOT)
    expect(ticket).toMatchObject({ fileName: '会議 2026.12.13.m4a', expiresAt })
    expect(url.searchParams.get('ticket')).toBeTruthy()
    expect(ticket.url).not.toContain('private-storage-grant')
    const token = Buffer.from(url.searchParams.get('ticket')!, 'base64url')
    expect(token.includes(Buffer.from(SOURCE))).toBe(false)

    const longTicket = service.ticket({ url: SOURCE, expiresAt: expiry(), fileName: 'meeting.webm' })
    expect(Date.parse(longTicket.expiresAt)).toBeLessThanOrEqual(Date.now() + 60_000)
  })

  it('rejects missing, modified, oversized, wrong-secret and expired tickets', async () => {
    const { app, service } = signedExpiry()
    const token = new URL(service.ticket({ url: SOURCE, expiresAt: expiry(), fileName: 'meeting.webm' }).url)
      .searchParams.get('ticket')!
    const changed = (token[0] === 'a' ? 'b' : 'a') + token.slice(1)
    for (const invalid of [undefined, changed, 'a'.repeat(8193)]) {
      const get = request(app).get(ROOT)
      if (invalid !== undefined) get.query({ ticket: invalid })
      const res = await get.expect(404)
      expect(res.headers['cache-control']).toBe('private, no-store')
      expect(res.body).toEqual({ error: 'recording_audio_ticket_unavailable' })
    }
    await request(signedExpiry('https://api.example.invalid', 'other secret').app)
      .get(ROOT).query({ ticket: token }).expect(404)

    const issuedAt = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(issuedAt)
    try {
      const brief = service.ticket({ url: SOURCE, expiresAt: expiry(20), fileName: 'meeting.webm' })
      clock.mockReturnValue(issuedAt + 21)
      await request(app).get(new URL(brief.url).pathname + new URL(brief.url).search).expect(404)
    } finally {
      clock.mockRestore()
    }

    await request(app).head(ROOT).query({ ticket: token }).expect(405)
    expect(() => service.ticket({ url: 'file:///private/video.webm', expiresAt: expiry(), fileName: 'video.webm' })).toThrow()
    expect(() => service.ticket({ url: SOURCE, expiresAt: expiry(-1), fileName: 'video.webm' })).toThrow()
  })
})

describe.skipIf(!ffmpegInstalled)('[COMP:recordings/download] real FFmpeg delivery', () => {
  it('streams a complete M4A and rejects a video with no audio stream', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'recording-audio-download-test-'))
    const app = express()
    app.get('/stored/:name', (req, res) => {
      if (req.query.signature !== 'test-storage-capability') return void res.sendStatus(403)
      res.sendFile(req.params.name, { root: dir })
    })
    const server = app.listen(0, '127.0.0.1')

    try {
      await once(server, 'listening')
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const service = createAudioDownloadService({ apiUrl: origin, signingSecret: SIGNING_SECRET })
      app.use('/api/recording-downloads', service.router)
      await ffmpeg('ffmpeg', [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:r=5', '-f', 'lavfi', '-i', 'sine=frequency=440',
        '-t', '2.4', '-c:v', 'libvpx', '-c:a', 'libopus', join(dir, 'with-audio.webm'),
      ])
      await ffmpeg('ffmpeg', [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:r=5', '-t', '1',
        '-c:v', 'mpeg4', join(dir, 'without-audio.mp4'),
      ])

      const withAudio = new URL(service.ticket({
        url: `${origin}/stored/with-audio.webm?signature=test-storage-capability`,
        expiresAt: expiry(), fileName: 'réunion.webm',
      }).url)
      const downloaded = await request(server).get(withAudio.pathname + withAudio.search)
        .buffer(true)
        .parse((stream, done) => {
          const chunks: Buffer[] = []
          stream.on('data', (chunk: Buffer) => { chunks.push(chunk) })
          stream.once('end', () => { done(null, Buffer.concat(chunks)) })
          stream.once('error', done)
        })
        .expect(200)
        .expect('Content-Type', 'audio/mp4')
        .expect('Cache-Control', 'private, no-store')
      expect(downloaded.headers['content-disposition']).toContain("filename*=UTF-8''r%C3%A9union.m4a")
      const exported = join(dir, 'download.m4a')
      await writeFile(exported, downloaded.body)
      const inspected = await ffmpeg('ffmpeg', ['-hide_banner', '-i', exported, '-progress', 'pipe:1', '-f', 'null', '-'])
      expect(inspected.stderr).toMatch(/Audio: aac/i)
      expect(inspected.stderr).not.toMatch(/Stream #.*: Video:/i)
      const audioLengthUs = Math.max(...[...inspected.stdout.matchAll(/out_time_us=(\d+)/g)].map(match => Number(match[1])))
      expect(audioLengthUs).toBeGreaterThan(2_350_000)
      expect(audioLengthUs).toBeLessThan(2_500_000)

      const withoutAudio = new URL(service.ticket({
        url: `${origin}/stored/without-audio.mp4?signature=test-storage-capability`,
        expiresAt: expiry(), fileName: 'without-audio.mp4',
      }).url)
      const noAudio = await request(server).get(withoutAudio.pathname + withoutAudio.search).expect(422)
      expect(noAudio.body).toEqual({ error: 'recording_has_no_audio' })
      expect(noAudio.headers['content-disposition']).toBeUndefined()
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it('limits concurrent exports and closes the upstream reader when the client disconnects', async () => {
    const app = express()
    const media = new EventEmitter()
    const clients: ClientRequest[] = []
    app.get('/stored', (_req, res) => {
      res.setHeader('Content-Type', 'video/webm')
      res.flushHeaders()
      res.once('close', () => media.emit('closed'))
      media.emit('opened')
    })
    const server = app.listen(0, '127.0.0.1')

    try {
      await once(server, 'listening')
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const service = createAudioDownloadService({ apiUrl: origin, signingSecret: SIGNING_SECRET })
      app.use('/api/recording-downloads', service.router)
      const ticket = new URL(service.ticket({ url: `${origin}/stored`, expiresAt: expiry(), fileName: 'video.webm' }).url)

      async function openExport() {
        const opened = once(media, 'opened', { signal: AbortSignal.timeout(3000) })
        const client = get(ticket)
        client.on('error', () => {})
        clients.push(client)
        await opened
        return client
      }

      const first = await openExport()
      await openExport()
      await request(server).get(ticket.pathname + ticket.search).expect('Retry-After', '5').expect(503)

      const closed = once(media, 'closed', { signal: AbortSignal.timeout(3000) })
      first.destroy()
      await closed
    } finally {
      clients.forEach(client => client.destroy())
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }, 10_000)
})

import { randomBytes, createHash } from 'node:crypto'
import { once } from 'node:events'
import { readdirSync, readFileSync } from 'node:fs'
import { createServer, ServerResponse } from 'node:http'
import { extname, join } from 'node:path'
import { createProxyServer } from 'http-proxy-3'
import { isApi } from './policy.mjs'

const types = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
}))

function staticSite(root) {
  // Only expose known assets. Never resolve a request path against the filesystem.
  const assets = new Map()
  function visit(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      const key = prefix + entry.name
      if (entry.isDirectory()) visit(path, key + '/')
      if (entry.isFile() && types.has(extname(key))) assets.set(key, readFileSync(path))
    }
  }
  visit(root, '/')
  const index = assets.get('/index.html')
  if (!index) throw new Error('Build frontend/dist first.')
  // Vite retains the theme bootstrap from index.html. Trust its exact bytes, not inline JS generally.
  const hashes = Array.from(index.toString().matchAll(/<script>([\s\S]*?)<\/script>/g), ([, text]) =>
    `'sha256-${createHash('sha256').update(text.replace(/\r\n?/g, '\n')).digest('base64')}'`)
  return (req, res, path, origin) => {
    if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405).end()
    if (path === '/' || (!extname(path) && req.headers.accept?.includes('text/html'))) path = '/index.html'
    if (!assets.has(path)) return res.writeHead(404).end()
    res.writeHead(200, {
      'Content-Type': types.get(extname(path)),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), display-capture=(), microphone=(self)',
      'Content-Security-Policy': [
        "default-src 'none'", `script-src 'self' ${hashes.join(' ')}`, "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:", "font-src 'self' data:", "media-src 'self' blob:",
        `connect-src 'self' ${origin.replace('http:', 'ws:')}`, "frame-ancestors 'none'",
        "base-uri 'none'", "form-action 'none'", "worker-src 'none'",
      ].join('; '),
    }).end(assets.get(path))
  }
}

export async function startServer({ backend, root, vite, port = 47831 }) {
  const serve = vite ? null : staticSite(root)
  const secret = randomBytes(32).toString('hex')
  const proxy = createProxyServer({ changeOrigin: true, secure: true, followRedirects: false })
  proxy.on('error', (_error, _req, res) => {
    if (res instanceof ServerResponse && !res.headersSent) res.writeHead(502).end('Upstream unavailable')
    else res.destroy()
  })
  proxy.on('proxyRes', (upstream, req) => {
    if (isApi(req.url.split('?')[0])) {
      upstream.headers['content-security-policy'] = "default-src 'none'; sandbox"
      upstream.headers['x-content-type-options'] = 'nosniff'
      upstream.headers['cache-control'] = 'no-store'
    }
  })

  const server = createServer()
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  function route(req, res, head) {
    const upgrade = head !== undefined
    const path = req.url.split('?')[0]
    const headers = req.headers
    // Manual pairing in Chrome connects directly to the relay. The backend checks
    // the exact extension ID and requires a separate pairing/session capability.
    const extension = upgrade && path === '/api/browser/relay' &&
      /^chrome-extension:\/\/[a-p]{32}$/.test(headers.origin)
    if (headers.host !== host || !/^\/(?!\/)/.test(path) || path.includes('\\') ||
        URL.parse(req.url, origin)?.pathname !== path ||
        (!extension && (headers['x-brian-desktop'] !== secret ||
          (headers.origin !== undefined && headers.origin !== origin)))) {
      return upgrade ? res.destroy() : res.writeHead(403).end()
    }
    delete headers['x-brian-desktop']
    const target = isApi(path) ? backend : vite
    if (!target) return upgrade ? res.destroy() : serve(req, res, path, origin)
    if (upgrade) proxy.ws(req, res, head, { target })
    else proxy.web(req, res, { target })
  }
  server.on('request', (req, res) => route(req, res))
  server.on('upgrade', route)
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const host = `127.0.0.1:${server.address().port}`
  const origin = `http://${host}`
  return {
    origin, secret,
    close() {
      server.close()
      for (const socket of sockets) socket.destroy()
    },
  }
}

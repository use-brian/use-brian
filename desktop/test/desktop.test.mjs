import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { allowResource, audioOnly, backendOrigin, externalLink, trustedFrame, trustedPage } from '../src/policy.mjs'
import { startServer } from '../src/server.mjs'

const origin = 'http://127.0.0.1:47831'

test('only bare HTTPS or local HTTP backend origins', () => {
  assert.equal(backendOrigin(), 'http://127.0.0.1:8080')
  assert.equal(backendOrigin('https://example.com:8443/'), 'https://example.com:8443')
  for (const value of ['http://example.com', 'file:///tmp', 'https://a:b@host', 'https://host/api',
    'https://host?token', 'https://host#hash', 'http://localhost.example', '']) {
    assert.throws(() => backendOrigin(value))
  }
})

test('confine navigation, executables and external handoffs', () => {
  assert.ok(trustedPage(origin, origin + '/#test'))
  for (const value of [origin + '/api', origin + '1', 'data:text/html,abc', 'file:///tmp', 'blob:' + origin + '/']) {
    assert.equal(trustedPage(origin, value), false)
  }
  const allow = (url, resourceType) => allowResource(origin, { url, resourceType })
  assert.ok(allow(origin + '/assets/main.js', 'script'))
  assert.ok(allow(origin + '/api/users', 'xhr'))
  assert.equal(allow(origin + '/api/users', 'script'), false)
  assert.equal(allow(origin, 'subFrame'), false)
  assert.equal(allow('https://example.org/', 'xhr'), false)
  assert.equal(allow('ws://localhost:8080/api', 'webSocket'), false)
  assert.equal(externalLink('https://auth.openai.com/login'), 'https://auth.openai.com/login')
  for (const value of ['javascript:alert(1)', 'file:///tmp', 'https://auth.openai.com.evil',
    'https://admin@chatgpt.com', 'http://chatgpt.com', 'https://chatgpt.com:9999']) {
    assert.equal(externalLink(value), null)
  }
})

test('request must be trusted main frame and exclusively microphone', () => {
  const details = { isMainFrame: true, requestingUrl: origin, securityOrigin: origin, mediaTypes: ['audio'] }
  assert.ok(trustedFrame(origin, details))
  assert.ok(audioOnly('media', details))
  for (const overrides of [{ isMainFrame: false }, { requestingUrl: origin + '/api' },
    { securityOrigin: 'https://bad.example' }, { embeddingOrigin: 'https://bad.example' }]) {
    assert.equal(trustedFrame(origin, { ...details, ...overrides }), false)
  }
  for (const mediaTypes of [undefined, [], ['video'], ['audio', 'video']]) {
    assert.equal(audioOnly('media', { mediaTypes }), false)
  }
  assert.equal(audioOnly('display-capture', details), false)
})

async function upstream(t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  return { server, url: `http://127.0.0.1:${server.address().port}` }
}

async function gateway(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'brian-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'index.html'), '<script>boot()</script>')
  writeFileSync(join(root, 'main.js'), 'test')
  if (process.platform !== 'win32') symlinkSync(join(root, 'main.js'), join(root, 'link.js'))
  const site = await startServer({ port: 0, root, ...options })
  t.after(site.close)
  return { url: site.origin, headers: { 'x-brian-desktop': site.secret } }
}

test('assets, SPA fallback, CSP, local authorization, traversal and DNS rebinding protections', async t => {
  const { url, headers } = await gateway(t)
  const page = await fetch(url, { headers })
  assert.equal(await page.text(), '<script>boot()</script>')
  assert.match(page.headers.get('content-security-policy'), /script-src 'self' 'sha256-/)
  assert.equal(await (await fetch(url + '/main.js?v=1', { headers })).text(), 'test')
  assert.equal((await fetch(url + '/link.js', { headers })).status, 404)
  assert.equal((await fetch(url + '/route', { headers: { ...headers, accept: 'text/html' } })).status, 200)
  assert.equal((await fetch(url)).status, 403)
  assert.equal((await fetch(url, { headers: { ...headers, origin: 'https://elsewhere.test' } })).status, 403)
  for (const options of [{ path: '/%2e%2e/main.js' }, { path: '//other.host' }, { headers: { ...headers, host: 'other.host' } }]) {
    const req = request(url, { headers, ...options })
    req.end()
    const [res] = await once(req, 'response')
    assert.equal(res.statusCode, 403)
    res.resume()
  }
})

test('proxy preserves signed path, query, body, bearer and streamed events; no desktop key upstream', async t => {
  let finish
  const api = await upstream(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    assert.equal(req.url, '/api/a%2Fb?x=a%20b')
    assert.equal(req.headers.authorization, 'Bearer fixture')
    assert.equal(req.headers['x-event-signature'], 'test')
    assert.equal(req.headers['x-brian-desktop'], undefined)
    assert.equal(body, '{"hello":true}')
    res.writeHead(201, { 'content-type': 'text/event-stream', 'x-workflow-run-id': '42' })
    res.write('data: first\n\n')
    finish = () => res.end('data: last\n\n')
  })
  const { url, headers } = await gateway(t, { backend: api.url })
  const res = await fetch(url + '/api/a%2Fb?x=a%20b', {
    method: 'POST', body: '{"hello":true}',
    headers: { ...headers, authorization: 'Bearer fixture', 'x-event-signature': 'test' },
    signal: AbortSignal.timeout(3000),
  })
  assert.equal(res.status, 201)
  assert.equal(res.headers.get('x-workflow-run-id'), '42')
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  assert.match((await reader.read()).value, /first/)
  finish()
  assert.match((await reader.read()).value, /last/)
  assert.equal((await fetch(url + '/api-other', { headers })).status, 404)
})

test('dev uses Vite for frontend, configured backend for API, returns 502 when unavailable', async t => {
  const vite = await upstream(t, (_, res) => res.end('vite'))
  const api = await upstream(t, (_, res) => res.end('api'))
  const { url, headers } = await gateway(t, { vite: vite.url, backend: api.url })
  assert.equal(await (await fetch(url + '/@vite/client', { headers })).text(), 'vite')
  assert.equal(await (await fetch(url + '/api', { headers })).text(), 'api')
  api.server.close()
  assert.equal((await fetch(url + '/api/health', { headers })).status, 502)
})

test('WebSocket upgrade routes API and Vite HMR; only relay accepts external extension', async t => {
  async function endpoint(name) {
    const { server, url } = await upstream(t)
    const ws = new WebSocketServer({ server })
    ws.on('connection', (peer, req) => peer.on('message', data => peer.send(`${name}:${req.url}:${req.headers.origin}:${data}`)))
    t.after(() => ws.close())
    return url
  }
  const { url, headers } = await gateway(t, { vite: await endpoint('vite'), backend: await endpoint('api') })
  async function echo(path, origin, auth) {
    const client = new WebSocket(url.replace('http:', 'ws:') + path, { origin, headers: auth, handshakeTimeout: 1500 })
    await once(client, 'open')
    client.send('hello')
    const [data] = await once(client, 'message')
    client.close()
    return data.toString()
  }
  const extension = 'chrome-extension://nnmbbacnkekaoccmkmlfaghjaamgdpjn'
  assert.equal(await echo('/api/chat', url, headers), `api:/api/chat:${url}:hello`)
  assert.equal(await echo('/?token=1', url, headers), `vite:/?token=1:${url}:hello`)
  assert.equal(await echo('/api/browser/relay', extension), `api:/api/browser/relay:${extension}:hello`)
  await assert.rejects(echo('/api/other', extension))
  await assert.rejects(echo('/api/browser/relay', 'https://example.org'))
})

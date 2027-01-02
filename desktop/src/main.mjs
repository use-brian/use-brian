import { app, BrowserWindow, dialog, session, shell, systemPreferences } from 'electron'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { allowResource, audioOnly, backendOrigin, externalLink, trustedFrame, trustedPage } from './policy.mjs'
import { startServer } from './server.mjs'

const vite = !app.isPackaged && process.argv.includes('--vite') ? 'http://127.0.0.1:5173' : null
let gateway
let window
let profile

async function askForMicrophone(owner) {
  const { response } = await dialog.showMessageBox(owner, {
    type: 'question', message: 'Allow Use Brian to use your microphone?',
    buttons: ['Deny', 'Allow'], defaultId: 0, cancelId: 0,
  })
  if (response !== 1) return false
  return process.platform !== 'darwin' || systemPreferences.askForMediaAccess('microphone')
}

function protectSession({ origin, secret }) {
  profile.webRequest.onBeforeRequest((details, done) => {
    done({ cancel: !allowResource(origin, details) })
  })
  profile.webRequest.onBeforeSendHeaders((details, done) => {
    if (!allowResource(origin, details)) return done({ cancel: true })
    details.requestHeaders['X-Brian-Desktop'] = secret
    done({ requestHeaders: details.requestHeaders })
  })
  function trusted(contents, details) {
    return window && !window.isDestroyed() && window.webContents === contents &&
      trustedPage(origin, contents.getURL()) && trustedFrame(origin, details)
  }
  let microphoneGranted = false
  let prompting = false
  profile.setPermissionCheckHandler((contents, permission, requester, details) => {
    if (!trusted(contents, details) || !trustedPage(origin, requester)) return false
    return permission === 'clipboard-sanitized-write' ||
      (microphoneGranted && permission === 'media' && details.mediaType === 'audio')
  })
  profile.setPermissionRequestHandler((contents, permission, reply, details) => {
    if (!trusted(contents, details)) return reply(false)
    if (permission === 'clipboard-sanitized-write') return reply(true)
    if (!audioOnly(permission, details) || prompting || !window.isFocused()) return reply(false)
    prompting = true
    askForMicrophone(window).catch(() => false).then(granted => {
      prompting = false
      microphoneGranted = Boolean(granted && trusted(contents, details))
      reply(microphoneGranted)
    })
  })
  profile.setDevicePermissionHandler(() => false)
  profile.setDisplayMediaRequestHandler((_request, reply) => reply({}))
}

async function openWindow() {
  const { origin } = gateway
  window = new BrowserWindow({
    title: 'Use Brian v2', width: 1280, height: 850, show: false,
    webPreferences: {
      session: profile, sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, webviewTag: false, allowRunningInsecureContent: false,
      devTools: Boolean(vite), navigateOnDragDrop: false,
    },
  })
  const contents = window.webContents
  contents.on('will-attach-webview', event => event.preventDefault())
  contents.on('will-frame-navigate', event => {
    if (!event.isMainFrame || !trustedPage(origin, event.url)) event.preventDefault()
  })
  contents.on('will-redirect', event => event.preventDefault())
  contents.setWindowOpenHandler(({ url }) => {
    const link = externalLink(url)
    if (link && trustedPage(origin, contents.getURL())) {
      void shell.openExternal(link).catch(() => dialog.showErrorBox('Use Brian', 'Cannot open the browser.'))
    }
    return { action: 'deny' }
  })
  window.on('closed', () => { window = null })
  await window.loadURL(origin)
  window?.show()
}

async function start() {
  const backend = backendOrigin(process.env.BRIAN_BACKEND_URL)
  const root = join(app.getAppPath(), app.isPackaged ? 'renderer' : '../frontend/dist')
  gateway = await startServer({ backend, root, vite })
  // Stable loopback origin keeps local drafts across launches. Never share them across backends or dev.
  const id = createHash('sha256').update(JSON.stringify([backend, vite])).digest('hex')
  profile = session.fromPartition(`persist:brian-${id}`)
  await profile.setProxy({ mode: 'direct' })
  protectSession(gateway)
  await openWindow()
  app.on('activate', () => {
    if (!window) openWindow().catch(fail)
  })
}

function fail(error) {
  dialog.showErrorBox('Cannot start Use Brian', error.message)
  app.quit()
}

app.enableSandbox()
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
app.on('will-quit', () => gateway?.close())
if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => window?.focus())
  app.whenReady().then(start).catch(fail)
} else {
  app.quit()
}

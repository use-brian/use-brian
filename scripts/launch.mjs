#!/usr/bin/env node
/**
 * One-command local boot for Use Brian (oss-local-brain-wedge.md §12.7).
 *
 * `pnpm start` — the whole single-player product with ChatGPT sign-in or a
 * model API credential:
 *   1. choose ChatGPT or load/prompt an API-key provider; generate JWT_SECRET,
 *      persisted under ~/.usebrian/config.json (a legacy ~/.sidanclaw/ dir is
 *      auto-migrated).
 *   2. build the workspace packages (turbo-cached; the apps run from source via
 *      tsx / next dev).
 *   3. start the embedded PGLite brain server (pg-wire socket on :54329) and wait
 *      until it accepts connections - it migrates open-schema-v1 on first boot.
 *   4. start the api (:4000), doc-sync sidecar (:8080), app-web (:3003), local
 *      Discord Gateway connector (:8090), local WhatsApp connector (:8091),
 *      local chat archive (:8092), local WeChat connector (:8093), and local
 *      browser relay (first free port from :8094), local Feishu connector
 *      (:8095), all pointed at the local API;
 *      single-process event buses.
 *   5. open the browser straight into an authenticated session as the local
 *      owner (/auth/local-session auto-provisions one Personal workspace — no
 *      /login, no /teams, no "dev" identity).
 *
 * The Postgres container is the code-identical escape hatch: set DATABASE_URL to
 * a real postgres:// string and the brain server step is skipped.
 *
 * Two env guards keep this same boot path usable without a human at the
 * keyboard — a headless self-host, and the scripted rig that `scripts/rig-up.sh`
 * drives for end-to-end testing (docs/workflow/local-rig.md). Neither changes
 * what the default interactive `pnpm start` does:
 *   USEBRIAN_NO_BROWSER=1  — don't open a browser at the end; print the entry URL.
 *   USEBRIAN_CORE_ONLY=1   — brain + api + doc-sync + app-web only; skip the
 *                            browser relay and the channel connectors, which
 *                            need per-channel credentials to do anything and
 *                            cost a port plus a readiness wait each.
 */
import { spawn } from 'node:child_process'
import { connect, createServer } from 'node:net'
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, readdirSync, statSync, rmSync, cpSync } from 'node:fs'
import { homedir, platform, arch, userInfo, tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline/promises'
import { resolveMessageStoreLaunch } from './message-store-launch.mjs'
import { bridgeEnv } from './bridge-env.mjs'
import { resolveApiPort } from './launch-ports.mjs'
import { resolveDocSyncLaunch, resolveOutpostMailbox } from './launch-outpost.mjs'
import { resolveLocalDatabaseSelection, startManagedLocalDatabase, applyManagedDatabaseEnv } from './managed-postgres-launch.mjs'
import { adminRigEnvironment, adminRuntimeNodeOptions, recordAdminGroups, adminStateDirectory, stopOwnedAdminGroups } from './rig-admin.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const adminOnly = process.argv.includes('--admin-only')
const referenceApplications = process.argv.includes('--reference-applications')
if (referenceApplications && !adminOnly) throw new Error('--reference-applications requires --admin-only')
const applicationComposition = referenceApplications ? 'reference' : 'normal'
const adminRunId = adminOnly ? randomBytes(16).toString('hex') : null
if (adminOnly) {
  const clean = adminRigEnvironment(ROOT, process.env)
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, clean, {USEBRIAN_ADMIN_RUN_ID:adminRunId})
}
const CONFIG_DIR = adminOnly ? process.env.USEBRIAN_CONFIG_DIR : join(homedir(), '.usebrian')
const LEGACY_CONFIG_DIR = join(homedir(), '.sidanclaw')
// Rebrand auto-migration: pre-rebrand installs keep their config, brain data,
// and connector files under ~/.sidanclaw/. Move the whole dir to ~/.usebrian/
// once (atomic same-filesystem rename; nothing else is running this early in
// boot). If BOTH exist, ~/.usebrian wins and the legacy dir is left untouched
// for the user to inspect — merging blind could clobber a newer config.
try {
  if (!adminOnly && !existsSync(CONFIG_DIR) && existsSync(LEGACY_CONFIG_DIR)) {
    renameSync(LEGACY_CONFIG_DIR, CONFIG_DIR)
    console.log(`[launch] migrated ${LEGACY_CONFIG_DIR} -> ${CONFIG_DIR}`)
  }
} catch (err) {
  console.warn(`[launch] could not migrate ${LEGACY_CONFIG_DIR} -> ${CONFIG_DIR}:`, err?.message ?? err)
}
const CONFIG_FILE = join(CONFIG_DIR, 'config.json')
const BRAIN_DIR = join(CONFIG_DIR, 'brain')
const FILES_DIR = join(CONFIG_DIR, 'files')

// Load use-brian/.env into process.env BEFORE any env read below, so `pnpm
// start` honors it the same way the standalone migrate + doc-sync paths
// already do (both dotenv.config this exact file). Without this the launcher
// only saw real shell vars, so a DATABASE_URL in .env was silently ignored and
// the embedded-vs-external decision (useEmbedded, below) never reacted to it.
// Self-contained (no dotenv dependency at the repo root): shell env always
// wins (we never overwrite an already-set var), full-line and inline `#`
// comments are stripped from unquoted values, and quoted values keep their
// contents verbatim so a DATABASE_URL/password containing `#` survives.
function loadDotEnv(path) {
  if (!existsSync(path)) return
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = raw.match(/^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*)$/)
    if (!m) continue
    const key = m[1]
    if (key in process.env) continue // shell wins; never override an existing var
    let val = m[2]
    const quote = val[0]
    if (quote === '"' || quote === "'") {
      const end = val.indexOf(quote, 1)
      val = end === -1 ? val.slice(1) : val.slice(1, end)
      if (quote === '"') val = val.replace(/\\n/g, '\n')
    } else {
      val = val.replace(/(^|\s)#.*$/, '').trim() // drop inline comment (`#` at start or after space)
    }
    process.env[key] = val
  }
}
if (!adminOnly) loadDotEnv(join(ROOT, '.env'))

// Hold the selected loopback port until the relay is ready to spawn. This
// avoids both colliding with an already-running local service and giving
// another process a long build-time window to claim the port after our check.
function reserveAvailablePort(preferredPort) {
  return new Promise((resolveReservation, reject) => {
    const tryPort = (port) => {
      if (port > 65_535) {
        reject(new Error(`no available browser relay port found from :${preferredPort}`))
        return
      }
      const server = createServer()
      server.unref()
      const onError = (err) => {
        if (err?.code === 'EADDRINUSE' || err?.code === 'EACCES') {
          tryPort(port + 1)
        } else {
          reject(err)
        }
      }
      server.once('error', onError)
      server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
        server.off('error', onError)
        resolveReservation({
          port,
          release: () => new Promise((resolveClose, rejectClose) => {
            server.close((err) => err ? rejectClose(err) : resolveClose())
          }),
        })
      })
    }
    tryPort(preferredPort)
  })
}

// The embedded brain uses a distinctive high port so it never collides with a
// developer's local Postgres on the default 5432 (verified failure mode).
// Outpost's local auth portal and sidecar avoid the usual production ports.
const outpostLocal = !adminOnly && (process.env.USEBRIAN_EDITION ?? '').trim().toLowerCase() === 'outpost'
const edition = outpostLocal ? 'outpost' : 'oss'
const docSyncLaunch = resolveDocSyncLaunch(process.env, outpostLocal)
const mailboxLaunch = resolveOutpostMailbox(process.env, outpostLocal)
const PORTS = { pglite: 54329, api: resolveApiPort(process.env.USEBRIAN_API_PORT), docSync: docSyncLaunch.port, appWeb: 3003, authWeb: Number(process.env.USEBRIAN_AUTH_WEB_PORT || 3105), discordConnector: 8090, waConnector: 8091, messageStore: 8092, wechatConnector: 8093, feishuConnector: 8095 }

// ── config (ChatGPT sign-in OR one API credential) ──────────────────
mkdirSync(CONFIG_DIR, { recursive: true })
// Older launcher versions persisted blob pointers in PGLite but left the bytes
// in /tmp. Preserve any blobs that still exist before selecting the durable path.
if (!adminOnly && !process.env.LOCAL_FILES_DIR?.trim() && !process.env.GCS_FILES_BUCKET?.trim()) {
  const legacyFilesDir = join(tmpdir(), 'sidanclaw-files')
  if (!existsSync(FILES_DIR) && existsSync(legacyFilesDir)) {
    try {
      cpSync(legacyFilesDir, FILES_DIR, { recursive: true })
      console.log(`[launch] migrated local files ${legacyFilesDir} -> ${FILES_DIR}`)
    } catch (err) {
      console.warn(`[launch] could not migrate local files from ${legacyFilesDir}:`, err?.message ?? err)
    }
  }
}
const config = existsSync(CONFIG_FILE) ? JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) : {}

// `.env` was already merged into process.env by loadDotEnv() above, and
// process.env is spread into the child's `env` below — so a Vertex/Alicloud
// credential set in .env reaches the api without any extra plumbing here.
let geminiKey = adminOnly ? undefined : process.env.GEMINI_API_KEY || config.geminiApiKey
let preferredProvider = adminOnly ? undefined :
  process.env.USEBRIAN_PREFERRED_PROVIDER ||
  config.preferredProvider
// Vertex / Alicloud are alternative LLM backends — a deployment in a region
// where Google blocks AI Studio (e.g. Hong Kong) has no Gemini key and uses
// one of these instead. Their presence skips the Gemini prompt entirely.
let hasLlmCredential = Boolean(
  geminiKey || process.env.VERTEX_PROJECT_ID || process.env.DASHSCOPE_API_KEY,
)
// The single-player owner identity — shown in the app, no login. Local config
// is the source of truth; prompt once (default the OS username) and persist.
let ownerName = process.env.USEBRIAN_OWNER_NAME || config.ownerName
if (!adminOnly && ((!hasLlmCredential && !preferredProvider) || !ownerName)) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  if (!hasLlmCredential && !preferredProvider) {
    console.log('Choose a model provider:')
    console.log('  1. Sign in with ChatGPT (no API key)')
    console.log('  2. Gemini API key')
    console.log('  Vertex AI and DashScope can still be configured in .env.')
    const choice = (await rl.question('Provider [1]: ')).trim() || '1'
    if (choice === '1') {
      preferredProvider = 'openai-codex'
    } else if (choice === '2') {
      geminiKey = (
        await rl.question('GEMINI_API_KEY (https://aistudio.google.com/apikey): ')
      ).trim()
      if (!geminiKey) {
        rl.close()
        console.error('A Gemini API key is required for that provider. Exiting.')
        process.exit(1)
      }
      preferredProvider = 'gemini'
      hasLlmCredential = true
    } else {
      rl.close()
      console.error('Choose 1 for ChatGPT or 2 for Gemini. Exiting.')
      process.exit(1)
    }
  }
  if (!ownerName) {
    const fallback = (userInfo().username || 'You').trim()
    ownerName = (await rl.question(`What should I call you? [${fallback}]: `)).trim() || fallback
  }
  rl.close()
}
const jwtSecret = config.jwtSecret || randomBytes(32).toString('hex')
// Shared secret for the API <-> doc-sync internal routes (both directions:
// API -> doc-sync `/internal/apply`, and doc-sync -> API `/internal/ingest-page`
// for the auto-on-save brain ingest). Generated + persisted like JWT_SECRET so
// both child processes get the same value; without it the auto-ingest enqueue
// is gated off and the API endpoint refuses.
const docSyncSecret = config.docSyncSecret || randomBytes(32).toString('hex')
// Shared API <-> Discord Gateway bridge secret. The local launcher owns both
// processes, so generate and persist it rather than requiring another setup
// value. An explicit DISCORD_CONNECTOR_SECRET overrides this for an external
// bridge deployment.
const discordConnectorSecret = process.env.DISCORD_CONNECTOR_SECRET || config.discordConnectorSecret || randomBytes(32).toString('hex')
// Shared API <-> WhatsApp bridge secret. Like Discord, local boot owns both
// processes and persists the generated value; explicit env values support an
// externally deployed connector.
const waConnectorSecret = process.env.WA_CONNECTOR_SECRET || config.waConnectorSecret || randomBytes(32).toString('hex')
// Shared API <-> WeChat iLink bridge secret. Pairing and long-polling require
// the bridge even for local-only use, so the launcher owns and persists it.
const wechatConnectorSecret = process.env.WECHAT_CONNECTOR_SECRET || config.wechatConnectorSecret || randomBytes(32).toString('hex')
// Shared API <-> Feishu/Lark long-connection bridge secret.
const feishuConnectorSecret = process.env.FEISHU_CONNECTOR_SECRET || config.feishuConnectorSecret || randomBytes(32).toString('hex')
// Loopback API -> chat archive append authentication. The launcher owns both
// processes, so this follows the same generate-once/persist lifecycle as the
// other local bridge secrets and is never printed.
const messageStoreHmacSecret = process.env.BRIAN_MESSAGE_STORE_HMAC_SECRET || config.messageStoreHmacSecret || randomBytes(32).toString('hex')
// Shared API <-> browser-relay authentication. An external value wins so a
// separately deployed relay can be used; otherwise local boot owns and keeps
// one stable secret for the relay it launches.
const browserRelaySecret = process.env.BROWSER_RELAY_SECRET || config.browserRelaySecret || randomBytes(32).toString('base64')
// AES-GCM key that encrypts connector OAuth refresh-tokens / PATs at rest in
// `connector_instance.credentials`. Without it the api boots with a null
// credential key and `/api/connectors/:provider/store-credentials` returns 503,
// so connectors (Google Calendar, GitHub, Notion, ...) can't be connected.
// Base64 of 32 random bytes -- the format `loadChannelCredentialKey` decodes.
// Generated + persisted like the other secrets so it survives restarts.
const channelCredentialKey = config.channelCredentialKey || randomBytes(32).toString('base64')
// AES-GCM key for saved browser sessions. Keep it stable across local restarts
// so sessions captured through My Browser or cloud browsing remain usable.
const browserVaultEncryptionKey = process.env.BROWSER_VAULT_ENCRYPTION_KEY || config.browserVaultEncryptionKey || randomBytes(32).toString('base64')
// Separate key for saved usernames/passwords. Keeping it distinct from the
// session-vault key limits the blast radius of either credential class.
const browserCredentialEncryptionKey = process.env.BROWSER_CREDENTIAL_ENCRYPTION_KEY || config.browserCredentialEncryptionKey || randomBytes(32).toString('base64')
writeFileSync(
  CONFIG_FILE,
  JSON.stringify({ ...config, ...(geminiKey ? { geminiApiKey: geminiKey } : {}), ...(preferredProvider ? { preferredProvider } : {}), jwtSecret, docSyncSecret, discordConnectorSecret, waConnectorSecret, wechatConnectorSecret, feishuConnectorSecret, messageStoreHmacSecret, browserRelaySecret, channelCredentialKey, browserVaultEncryptionKey, browserCredentialEncryptionKey, ownerName }, null, 2),
)

// External-store escape hatch: a real Postgres URL skips the embedded brain.
// USEBRIAN_LOCAL_DATABASE=managed-postgres selects the explicit managed native
// branch instead (deployment.md → "Local database runtime").
let localDatabase
try {
  localDatabase = resolveLocalDatabaseSelection(process.env, { platform: platform(), arch: arch() })
} catch (err) {
  console.error(`[launch] ${err.message}`)
  process.exit(1)
}
const useEmbedded = localDatabase.kind === 'embedded'
const databaseUrl = process.env.DATABASE_URL || `postgres://localhost:${PORTS.pglite}/postgres`
// Core-only: the product surface without the channel bridges (see header).
const coreOnly = ['1', 'true'].includes((process.env.USEBRIAN_CORE_ONLY ?? '').trim().toLowerCase())
const useLocalDiscordConnector = !coreOnly && !process.env.DISCORD_CONNECTOR_URL
const useLocalWaConnector = !coreOnly && !process.env.WA_CONNECTOR_URL
const useLocalWechatConnector = !coreOnly && !process.env.WECHAT_CONNECTOR_URL
const useLocalFeishuConnector = !coreOnly && !process.env.FEISHU_CONNECTOR_URL
const useLocalBrowserRelay = !coreOnly && !process.env.BROWSER_RELAY_URL
const browserRelayReservation = useLocalBrowserRelay ? await reserveAvailablePort(8094) : null
const browserRelayPort = browserRelayReservation?.port
const messageStoreLaunch = resolveMessageStoreLaunch({ root: ROOT, env: process.env })

const env = {
  ...process.env,
  NODE_ENV: 'development',
  // `...process.env` already carries every LLM credential from .env
  // (VERTEX_PROJECT_ID, VERTEX_LOCATION, VERTEX_SERVICE_ACCOUNT_JSON,
  // DASHSCOPE_API_KEY, DASHSCOPE_BASE_URL) — the child (apps/api) accepts any
  // one and Gemini may be absent. Only GEMINI_API_KEY is overridden here, to
  // carry the config-persisted / just-prompted value when it isn't in .env.
  GEMINI_API_KEY: adminOnly ? '' : geminiKey,
  USEBRIAN_PREFERRED_PROVIDER: adminOnly ? '' : preferredProvider,
  JWT_SECRET: jwtSecret,
  DATABASE_URL: databaseUrl,
  LOCAL_FILES_DIR: process.env.LOCAL_FILES_DIR?.trim() || FILES_DIR,
  USEBRIAN_SINGLE_PROCESS: '1',
  // API <-> doc-sync internal auth + the base URL doc-sync POSTs back to for the
  // auto-on-save brain ingest. 127.0.0.1 (not localhost) avoids the IPv6 ::1
  // resolution that the api's IPv4 listener refuses.
  DOC_SYNC_SECRET: docSyncSecret,
  ...docSyncLaunch.env,
  // Encrypts connector credentials at rest (see generation note above).
  CHANNEL_CREDENTIAL_KEY: channelCredentialKey,
  // Each bridge's URL + secret, exported only when something will answer on it
  // (bridge-env.mjs holds the rule and its tests).
  ...bridgeEnv('DISCORD_CONNECTOR', { useLocal: useLocalDiscordConnector, port: PORTS.discordConnector, secret: discordConnectorSecret }),
  ...bridgeEnv('WA_CONNECTOR', { useLocal: useLocalWaConnector, port: PORTS.waConnector, secret: waConnectorSecret }),
  ...bridgeEnv('WECHAT_CONNECTOR', { useLocal: useLocalWechatConnector, port: PORTS.wechatConnector, secret: wechatConnectorSecret }),
  ...bridgeEnv('FEISHU_CONNECTOR', { useLocal: useLocalFeishuConnector, port: PORTS.feishuConnector, secret: feishuConnectorSecret }),
  ...bridgeEnv('BROWSER_RELAY', { useLocal: useLocalBrowserRelay, port: browserRelayPort, secret: browserRelaySecret }),
  BROWSER_VAULT_ENCRYPTION_KEY: browserVaultEncryptionKey,
  BROWSER_CREDENTIAL_ENCRYPTION_KEY: browserCredentialEncryptionKey,
  ...(messageStoreLaunch.enabled
    ? {
        BRIAN_MESSAGE_STORE_URL: `http://127.0.0.1:${PORTS.messageStore}`,
        BRIAN_MESSAGE_STORE_HMAC_SECRET: messageStoreHmacSecret,
        BRIAN_MESSAGE_STORE_ADDR: `127.0.0.1:${PORTS.messageStore}`,
      }
    : {}),
  API_INTERNAL_URL: `http://127.0.0.1:${PORTS.api}`,
  // The embedded brain is one PGLite instance with a single shared session;
  // concurrent pool connections clobber its unnamed prepared statement. Force
  // client.ts onto a single serialized connection (see its SINGLE_CONNECTION
  // note + oss-local-brain-wedge.md §12.4). The external-Postgres escape hatch
  // leaves it unset — a real Postgres isolates statements per connection.
  ...(useEmbedded ? { PG_SINGLE_CONNECTION: '1' } : {}),
  // Local launcher defaults to OSS; set USEBRIAN_EDITION=outpost for the
  // multi-user auth portal path used by home-server style deployments.
  NEXT_PUBLIC_USEBRIAN_EDITION: edition,
  USEBRIAN_EDITION: edition,
  USEBRIAN_OWNER_NAME: ownerName,
  API_URL: `http://localhost:${PORTS.api}`,
  // OAuth callbacks and local-owner redirects use the browser-facing origin,
  // which may differ from the app-web listener behind a proxy or tunnel.
  APP_URL: process.env.APP_URL?.trim() || `http://localhost:${PORTS.appWeb}`,
  NEXT_PUBLIC_API_URL: `http://localhost:${PORTS.api}`,
  // Browsers can run on another machine. Use app-web's /api proxy by default;
  // API_URL above remains the server-side target on this machine.
  PUBLIC_API_URL: process.env.PUBLIC_API_URL ?? '',
  PORT: String(PORTS.api),
  ...(outpostLocal ? {
    AUTH_PORTAL_URL: process.env.AUTH_PORTAL_URL || `http://localhost:${PORTS.authWeb}`,
    AUTHED_APP_URL: process.env.AUTHED_APP_URL || `http://localhost:${PORTS.appWeb}`,
    PUBLIC_PRIMARY_AUTH_URL: process.env.PUBLIC_PRIMARY_AUTH_URL || `http://localhost:${PORTS.authWeb}`,
    NEXT_PUBLIC_PRIMARY_AUTH_URL: process.env.NEXT_PUBLIC_PRIMARY_AUTH_URL || `http://localhost:${PORTS.authWeb}`,
    INTERNAL_API_URL: process.env.INTERNAL_API_URL || `http://127.0.0.1:${PORTS.api}`,
    OUTPOST_AUTH_EMAIL_ENABLED: process.env.OUTPOST_AUTH_EMAIL_ENABLED || 'true',
    OUTPOST_AUTH_OIDC_ENABLED: process.env.OUTPOST_AUTH_OIDC_ENABLED || 'false',
    // Synthetic defaults apply only when the launcher owns the mailbox.
    // External SMTP settings already flow through ...process.env unchanged.
    ...mailboxLaunch.env,
  } : {}),
}

// ── helpers ────────────────────────────────────────────────────────
const children = []
// Per-child V8 heap caps (MB). Without a cap, a leak in any one child grows
// until the OS swaps the whole machine to death; with one, the leaking child
// OOMs alone, run()'s exit handler names it, and the launcher shuts down
// cleanly. The platform repo already caps its API dev process the same way.
// Sized generously above observed steady-state; override with USEBRIAN_HEAP_MB.
const HEAP_MB = { pglite: 1024, api: 2048, 'doc-sync': 1024, 'app-web': 2048, 'auth-web': 1024, mailbox: 256, 'browser-relay': 512, 'discord-connector': 512, 'wa-connector': 512, 'wechat-connector': 512, 'feishu-connector': 512 }
function run(label, cmd, args, extraEnv = {}, cwd = ROOT) {
  const heapMb = Number(process.env.USEBRIAN_HEAP_MB) || HEAP_MB[label]
  const nodeOptions = heapMb
    ? { NODE_OPTIONS: `${adminOnly ? adminRuntimeNodeOptions(ROOT) : env.NODE_OPTIONS ?? ''} --max-old-space-size=${heapMb}`.trim() }
    : {}
  const child = spawn(cmd, args, { cwd, env: { ...env, ...nodeOptions, ...extraEnv }, detached: adminOnly, stdio: ['ignore', 'inherit', 'inherit'] })
  child.on('error', (err) => {
    if (!shuttingDown) {
      console.error(`[launch] could not start ${label}: ${err.message}`)
      shutdown(1)
    }
  })
  child.on('exit', (code) => {
    if (!shuttingDown && code) { console.error(`[launch] ${label} exited with code ${code}; shutting down.`); shutdown(1) }
  })
  children.push(child)
  if(adminOnly)recordAdminGroups(ROOT,adminRunId,children.map(item=>item.pid).filter(Boolean),applicationComposition)
  return child
}
function waitForPort(port, label, timeoutMs = 60_000) {
  const start = Date.now()
  return new Promise((resolveReady, reject) => {
    const tick = () => {
      const sock = connect({ port, host: '127.0.0.1' }, () => { sock.end(); resolveReady() })
      sock.on('error', () => {
        sock.destroy()
        if (Date.now() - start > timeoutMs) reject(new Error(`${label} did not come up on :${port} within ${timeoutMs}ms`))
        else setTimeout(tick, 400)
      })
    }
    tick()
  })
}
function runOnce(label, cmd, args) {
  return new Promise((res, rej) => {
    const c = spawn(cmd, args, { cwd: ROOT, env, stdio: ['ignore', 'inherit', 'inherit'] })
    c.on('exit', (code) => (code ? rej(new Error(`${label} failed (${code})`)) : res()))
  })
}
function openBrowser(url) {
  const cmd = platform() === 'darwin' ? 'open' : platform() === 'win32' ? 'start' : 'xdg-open'
  spawn(cmd, [url], { stdio: 'ignore', detached: true }).unref()
}
// Next 16 defaults to Turbopack, which HARD-REQUIRES the native @next/swc
// binding for this platform (it crashes on boot with "native bindings are not
// available" when only the WASM fallback loaded). That happens when node_modules
// was populated on a different OS/arch and copied over (e.g. a Linux-built tree
// synced to a Mac) rather than freshly `pnpm install`ed here. Detect the missing
// native binding and fall back to Next's webpack mode, which runs on the WASM
// swc bindings. A healthy install keeps Turbopack. Override with USEBRIAN_WEBPACK.
function nextHasNativeSwc() {
  const a = arch()
  const p = platform()
  const pkgs =
    p === 'linux' ? [`@next/swc-linux-${a}-gnu`, `@next/swc-linux-${a}-musl`]
    : p === 'win32' ? [`@next/swc-win32-${a}-msvc`]
    : [`@next/swc-${p}-${a}`]
  try {
    // pnpm nests the @next/swc-* optional deps under `next`, not where app-web
    // can reach them — resolve relative to next's own package, not app-web's.
    const appReq = createRequire(join(ROOT, 'apps/app-web/package.json'))
    const nextReq = createRequire(appReq.resolve('next/package.json'))
    return pkgs.some((pkg) => {
      try { nextReq.resolve(`${pkg}/package.json`); return true } catch { return false }
    })
  } catch {
    // Can't even resolve `next` — don't second-guess; keep the default (Turbopack).
    return true
  }
}
// Turbopack's persistent dev cache is keyed by a generation id (the Next
// version, or a config hash). When that key changes — a Next bump, a
// turbopack config edit — it starts a FRESH generation and never reclaims the
// old one, so the cache grows monotonically across upgrades. Observed
// 2026-07-21: 7.9 GB across two generations (5.5 GB active + 1.4 GB orphaned
// five days earlier), which put next-server at 4.0 GB RSS *before compiling a
// single route* and OOM-killed app-web against its 2048 MB heap cap. With a
// cold cache the same server idles at 322 MB and peaks at 187 MB of V8 heap
// after eight routes — so the cap was never the problem, the cache was.
//
// Prune conservatively: keep the most recently written generation (the live
// one) and drop generations untouched for >7 days. Everything here is
// regenerable build output; the worst case is one slower first compile.
const CACHE_STALE_DAYS = 7
const CACHE_WARN_BYTES = 4 * 1024 ** 3
function dirSizeBytes(dir) {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    try { total += entry.isDirectory() ? dirSizeBytes(p) : statSync(p).size } catch { /* raced */ }
  }
  return total
}
function pruneTurbopackCache() {
  const cacheDir = join(ROOT, 'apps/app-web/.next/dev/cache/turbopack')
  if (!existsSync(cacheDir)) return
  try {
    const gens = readdirSync(cacheDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => {
        const p = join(cacheDir, e.name)
        let newest = 0
        for (const f of readdirSync(p, { withFileTypes: true })) {
          try { newest = Math.max(newest, statSync(join(p, f.name)).mtimeMs) } catch { /* raced */ }
        }
        return { name: e.name, path: p, newest }
      })
    if (gens.length === 0) return
    gens.sort((a, b) => b.newest - a.newest)
    const cutoff = Date.now() - CACHE_STALE_DAYS * 86_400_000
    // gens[0] is the live generation — never a prune candidate, however old.
    const stale = gens.slice(1).filter((g) => g.newest < cutoff)
    let freed = 0
    for (const g of stale) {
      try { freed += dirSizeBytes(g.path); rmSync(g.path, { recursive: true, force: true }) } catch { /* best effort */ }
    }
    if (freed > 0) {
      const human = freed >= 1024 ** 3 ? `${(freed / 1024 ** 3).toFixed(1)} GB` : `${Math.round(freed / 1024 ** 2)} MB`
      console.log(`[launch] pruned ${stale.length} stale Turbopack cache generation(s), freed ${human}`)
    }
    const remaining = dirSizeBytes(cacheDir)
    if (remaining > CACHE_WARN_BYTES) {
      console.warn(
        `[launch] Turbopack dev cache is ${(remaining / 1024 ** 3).toFixed(1)} GB (one live generation). ` +
        `This inflates next-server RSS and can OOM app-web against its ${HEAP_MB['app-web']} MB heap cap — ` +
        `run \`rm -rf apps/app-web/.next\` if app-web starts dying.`,
      )
    }
  } catch (err) {
    console.warn('[launch] could not inspect the Turbopack dev cache:', err?.message ?? err)
  }
}

let shuttingDown = false
// Managed native database handle (null for the embedded and external branches).
let managedDatabase = null
function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  for (const c of children) {
    if (adminOnly && c.pid) {
      try { process.kill(-c.pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') console.warn('[launch] child group shutdown failed:', error.code) }
    } else c.kill('SIGTERM')
  }
  const exitAfterChildren = () => setTimeout(() => {
    if(adminOnly){try{stopOwnedAdminGroups(ROOT,undefined,(pid,signal)=>process.kill(pid,signal===0?0:'SIGKILL'))}catch(error){console.warn('[launch] owned forced cleanup refused:',error.message)}}
    process.exit(code)
  }, 1500)
  // The managed database stops through its fenced pg_ctl after the clients.
  if (managedDatabase) {
    managedDatabase.stop(20_000).then((result) => {
      if (result?.timedOut) console.warn('[launch] managed PostgreSQL stop is still running; its fence blocks a new start until it exits.')
    }, (err) => console.warn('[launch] managed PostgreSQL stop failed:', err?.message ?? err)).finally(exitAfterChildren)
  } else exitAfterChildren()
}
process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))
if(adminOnly){
 const deadline=Date.parse(env.BRIAN_ADMIN_DEADLINE_UTC);
 console.log('[launch] administrative runtime deadline '+env.BRIAN_ADMIN_DEADLINE_UTC)
 setTimeout(()=>shutdown(0),Math.max(1,deadline-Date.now()))
}

// ── boot sequence ──────────────────────────────────────────────────
console.log('[launch] building workspace packages (turbo-cached)...')
await runOnce('build', 'pnpm', ['exec', 'turbo', 'run', 'build', '--filter=./packages/*'])

if (localDatabase.kind === 'managed-postgres') {
  const profileDirectory = join(CONFIG_DIR, 'managed-postgres')
  console.log(`[launch] starting managed local PostgreSQL at ${profileDirectory} ...`)
  try {
    managedDatabase = await startManagedLocalDatabase({
      root: ROOT,
      profileDirectory,
      legacyBrainDirectory: BRAIN_DIR,
      artifactDirectory: localDatabase.artifactDirectory,
      transfer: localDatabase.transfer === true,
      env: process.env,
      onExit: ({ code, signal, lost }) => {
        if (shuttingDown) return
        console.error(`[launch] managed PostgreSQL exited (${lost ? 'ownership lost' : signal ?? code}); shutting down.`)
        managedDatabase = null
        shutdown(1)
      },
    })
  } catch (err) {
    if (err?.code === 'MANAGED_NATIVE_TRANSFER_REQUIRED') {
      console.error(`[launch] ${BRAIN_DIR} holds an existing embedded brain and was not changed. To move it to managed PostgreSQL, also set USEBRIAN_MANAGED_POSTGRES_TRANSFER=1; unset USEBRIAN_LOCAL_DATABASE to keep using it as is.`)
    } else if (err?.code === 'MANAGED_NATIVE_TRANSFER_REFUSED') {
      console.error(`[launch] the transfer of ${BRAIN_DIR} to managed PostgreSQL stopped before the switch (${err?.message ?? err}). The embedded brain is still your brain and was not changed. Unset USEBRIAN_LOCAL_DATABASE to keep using it, or fix the cause and launch again to retry from the start.`)
    } else console.error(`[launch] managed PostgreSQL refused to start: ${err?.message ?? err}`)
    process.exit(1)
  }
  applyManagedDatabaseEnv(env, managedDatabase.urls)
  if (managedDatabase.transfer) console.log(`[launch] existing brain transferred to managed PostgreSQL; ${BRAIN_DIR} is kept unchanged (receipt ${managedDatabase.transfer.receiptPath}).`)
  console.log(`[launch] managed brain ready on 127.0.0.1:${managedDatabase.port}.`)
} else if (useEmbedded) {
  console.log(`[launch] starting embedded brain (PGLite) at ${BRAIN_DIR} on :${PORTS.pglite} ...`)
  run('pglite', 'pnpm', ['--filter', '@use-brian/api-open', 'exec', 'tsx', 'src/pglite-server.ts'],
    { PGLITE_DATA_DIR: BRAIN_DIR, PGLITE_PORT: String(PORTS.pglite) })
  await waitForPort(PORTS.pglite, 'embedded brain')
  console.log('[launch] brain ready.')
} else {
  console.log('[launch] DATABASE_URL set — using external Postgres (run migrations separately).')
}

if (messageStoreLaunch.enabled) {
  console.log(`[launch] starting local chat message store (:${PORTS.messageStore}, ${messageStoreLaunch.source}) ...`)
  // The archive runs against its OWN database, not the brain's. Two reasons it
  // cannot simply inherit DATABASE_URL:
  //
  //  - it would migrate its schema into the platform's database, which is
  //    exactly the coupling migration 3946 removed; and
  //  - the brain commonly connects as a superuser, and the archive refuses to
  //    start as one — superusers bypass row-level security even when FORCED,
  //    which would silently expose every owner's messages to every query.
  //
  // Point BRIAN_MESSAGE_STORE_DATABASE_URL at a database owned by a dedicated
  // NOSUPERUSER role. Unset, the archive is skipped rather than started against
  // the wrong database.
  const messageStoreDbUrl = process.env.BRIAN_MESSAGE_STORE_DATABASE_URL
  if (!messageStoreDbUrl) {
    console.log(
      '[launch] chat message store skipped: set BRIAN_MESSAGE_STORE_DATABASE_URL to its own\n'
      + '         database (a NOSUPERUSER role, with pgvector + pg_trgm installed).',
    )
  } else {
  run(
    'message-store',
    messageStoreLaunch.cmd,
    messageStoreLaunch.args,
    {
      DATABASE_URL: messageStoreDbUrl,
      BRIAN_MESSAGE_STORE_MEDIA_ROOT:
        process.env.BRIAN_MESSAGE_STORE_MEDIA_ROOT || join(CONFIG_DIR, 'chat-archive-media'),
      // Forward whichever embedding credential is configured. The archive uses
      // the same first-match-wins order as the brain, so a stale GEMINI_API_KEY
      // here would shadow a valid DashScope key and silently pick the wrong
      // provider — pass through only what is actually set.
      ...(process.env.GEMINI_API_KEY ? { GEMINI_API_KEY: process.env.GEMINI_API_KEY } : {}),
      ...(process.env.DASHSCOPE_API_KEY ? { DASHSCOPE_API_KEY: process.env.DASHSCOPE_API_KEY } : {}),
      ...(process.env.DASHSCOPE_BASE_URL ? { DASHSCOPE_BASE_URL: process.env.DASHSCOPE_BASE_URL } : {}),
      BRIAN_PLATFORM_URL: `http://127.0.0.1:${PORTS.api}`,
    },
    messageStoreLaunch.cwd,
  )
  await waitForPort(PORTS.messageStore, 'chat message store')
  }
} else if (messageStoreLaunch.reason === 'not_found') {
  console.log('[launch] chat message store checkout not found — local chat archive is disabled for this session.')
}

if (useLocalBrowserRelay) {
  await browserRelayReservation.release()
  console.log(`[launch] starting browser relay (:${browserRelayPort}) ...`)
  run('browser-relay', 'pnpm', ['--filter', '@use-brian/browser-relay', 'exec', 'tsx', 'src/index.ts'], {
    HOST: '127.0.0.1',
    PORT: String(browserRelayPort),
    JWT_SECRET: jwtSecret,
    BROWSER_RELAY_SECRET: browserRelaySecret,
    BROWSER_AUTHORITY_API_URL: `http://127.0.0.1:${PORTS.api}`,
  })
  await waitForPort(browserRelayPort, 'browser relay')
}

if(adminOnly){
 run('mailbox',process.execPath,[join(ROOT,'scripts/rig-mailbox.mjs'),join(adminStateDirectory(ROOT,env),'mailbox'),env.SMTP_PORT])
 await waitForPort(Number(env.SMTP_PORT),'synthetic SMTP capture')
 run('auth-web','pnpm',['--filter','@use-brian/auth-web','dev'])
 await waitForPort(3005,'application sign-in portal')
} else if (outpostLocal) {
  if (mailboxLaunch.enabled) {
    const mailboxDir = join(CONFIG_DIR, 'mailbox')
    mkdirSync(mailboxDir, { recursive: true })
    console.log(`[launch] starting synthetic outpost mailbox (:${mailboxLaunch.port}) ...`)
    run('mailbox', process.execPath, [join(ROOT, 'scripts/rig-mailbox.mjs'), mailboxDir, String(mailboxLaunch.port)])
    await waitForPort(mailboxLaunch.port, 'synthetic SMTP capture')
  }
  console.log(`[launch] starting auth-web (:${PORTS.authWeb}) ...`)
  run('auth-web', 'pnpm', ['--filter', '@use-brian/auth-web', 'exec', 'next', 'dev', '--port', String(PORTS.authWeb)])
  await waitForPort(PORTS.authWeb, 'application sign-in portal', 120_000)
}

console.log(`[launch] starting api (:${PORTS.api}), doc-sync (:${PORTS.docSync}), app-web (:${PORTS.appWeb}) ...`)
run('api', 'pnpm', ['--filter', '@use-brian/api-open', 'exec', 'tsx', 'src/index.ts', ...(adminOnly ? ['--admin-only', '--no-workers'] : []), ...(referenceApplications ? ['--reference-applications'] : [])])
run('doc-sync', 'pnpm', ['--filter', '@use-brian/doc-sync', 'exec', 'tsx', 'src/index.ts'],
  { PORT: String(PORTS.docSync) })
pruneTurbopackCache()
const forceWebpack = process.env.USEBRIAN_WEBPACK === '1' || !nextHasNativeSwc()
if (forceWebpack) {
  console.log('[launch] native @next/swc binding for this platform not found — starting app-web with webpack (run `pnpm install` to restore Turbopack).')
  run('app-web', 'pnpm', ['--filter', 'app-web', 'exec', 'next', 'dev', '--webpack', '--port', String(PORTS.appWeb)])
} else {
  run('app-web', 'pnpm', ['--filter', 'app-web', 'dev'])
}

// Wait for BOTH the api (:4000) and app-web (:3003) before opening the browser.
// The entry URL immediately proxies to the api's /auth/local-session, and the
// api binds its port only after its workers + tool registry finish booting
// (well after app-web's ~200ms dev-server start). Waiting on app-web alone
// raced that startup and 500'd local-session with ECONNREFUSED.
await Promise.all([
  waitForPort(PORTS.api, 'api', 120_000),
  waitForPort(PORTS.appWeb, 'app-web', 120_000),
])
if (useLocalDiscordConnector) {
  console.log(`[launch] starting Discord Gateway connector (:${PORTS.discordConnector}) ...`)
  run('discord-connector', 'pnpm', ['--filter', '@use-brian/discord-connector', 'exec', 'tsx', 'src/index.ts'], {
    PORT: String(PORTS.discordConnector),
    USEBRIAN_API_URL: `http://127.0.0.1:${PORTS.api}`,
  })
  await waitForPort(PORTS.discordConnector, 'Discord Gateway connector')
}
if (useLocalWaConnector) {
  console.log(`[launch] starting WhatsApp connector (:${PORTS.waConnector}) ...`)
  run('wa-connector', 'pnpm', ['--filter', '@use-brian/wa-connector', 'exec', 'tsx', 'src/index.ts'], {
    PORT: String(PORTS.waConnector),
    USEBRIAN_API_URL: `http://127.0.0.1:${PORTS.api}`,
    WA_LOCAL_CREDS_DIR: join(CONFIG_DIR, 'wa-creds'),
  })
  await waitForPort(PORTS.waConnector, 'WhatsApp connector')
}
if (useLocalWechatConnector) {
  console.log(`[launch] starting WeChat connector (:${PORTS.wechatConnector}) ...`)
  run('wechat-connector', 'pnpm', ['--filter', '@use-brian/wechat-connector', 'exec', 'tsx', 'src/index.ts'], {
    PORT: String(PORTS.wechatConnector),
    USEBRIAN_API_URL: `http://127.0.0.1:${PORTS.api}`,
  })
  await waitForPort(PORTS.wechatConnector, 'WeChat connector')
}
if (useLocalFeishuConnector) {
  console.log(`[launch] starting Feishu/Lark connector (:${PORTS.feishuConnector}) ...`)
  run('feishu-connector', 'pnpm', ['--filter', '@use-brian/feishu-connector', 'exec', 'tsx', 'src/index.ts'], {
    PORT: String(PORTS.feishuConnector),
    USEBRIAN_API_URL: `http://127.0.0.1:${PORTS.api}`,
  })
  await waitForPort(PORTS.feishuConnector, 'Feishu/Lark connector')
}
const entryUrl = outpostLocal
  ? (env.AUTH_PORTAL_URL || `http://localhost:${PORTS.authWeb}`)
  : new URL('/api/auth/local-session', env.APP_URL).href
// A bridge is `off` when core-only skipped it and `external` only when some
// other deployment owns it — the two are not the same thing to a reader
// wondering why a channel is silent.
const bridgeStatus = (label, useLocal, port) =>
  useLocal ? ` · ${label} :${port}` : coreOnly ? ` · ${label} off` : ` · ${label} external`
const discordStatus = bridgeStatus('discord', useLocalDiscordConnector, PORTS.discordConnector)
const waStatus = bridgeStatus('whatsapp', useLocalWaConnector, PORTS.waConnector)
const messageStoreStatus = messageStoreLaunch.enabled ? ` · chat-archive :${PORTS.messageStore}` : ' · chat-archive off'
const wechatStatus = bridgeStatus('wechat', useLocalWechatConnector, PORTS.wechatConnector)
const feishuStatus = bridgeStatus('feishu', useLocalFeishuConnector, PORTS.feishuConnector)
const browserRelayStatus = bridgeStatus('browser-relay', useLocalBrowserRelay, browserRelayPort)
const authWebStatus = outpostLocal ? ` · auth-web :${PORTS.authWeb} · smtp ${mailboxLaunch.enabled ? 'fixture :' + mailboxLaunch.port : 'external'}` : ''
const noBrowser = ['1', 'true'].includes((process.env.USEBRIAN_NO_BROWSER ?? '').trim().toLowerCase())
console.log(`\n[launch] Use Brian is up. ${noBrowser ? `Entry URL: ${entryUrl}` : `Opening ${entryUrl}`}\n  (edition ${edition} · api :${PORTS.api} · doc-sync :${PORTS.docSync} · app-web :${PORTS.appWeb}${authWebStatus}${discordStatus}${waStatus}${messageStoreStatus}${wechatStatus}${feishuStatus}${browserRelayStatus})\n  Ctrl-C to stop everything.\n`)
if (preferredProvider === 'openai-codex') {
  console.log('[launch] Open Settings → AI providers to complete ChatGPT sign-in.')
}
if (!noBrowser) openBrowser(entryUrl)

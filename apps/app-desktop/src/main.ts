/**
 * Canvas Desktop — Electron main process (the IO shell).
 *
 * A hardened BrowserWindow loads app-web's locally packaged desktop renderer
 * (or the deployed web app in development compatibility mode) and adds the
 * native capabilities a browser cannot: a global quick-capture hotkey, a tray,
 * OS-level menus, a `usebrian://` deep-link protocol, and a system-browser
 * sign-in flow (RFC 8252 + PKCE). Product UI is served by apps/app-web; the
 * only shell-owned interactive surface is the bundled ambient Brian companion.
 * It owns no backend. All decisions are delegated to the pure helpers
 * (config / window-policy / deep-link / quick-capture / desktop-auth) so this
 * file stays thin and they stay tested.
 *
 * Spec: docs/architecture/features/app-desktop.md → "main.ts"
 * [COMP:app-desktop/main]
 */

import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import { existsSync, writeFileSync, readFileSync, rmSync, renameSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  app,
  shell,
  globalShortcut,
  ipcMain,
  session,
  safeStorage,
  dialog,
  powerMonitor,
  powerSaveBlocker,
  screen,
  systemPreferences,
  net,
  BrowserWindow,
  BaseWindow,
  WebContentsView,
  Tray,
  Menu,
  Notification,
  nativeImage,
  desktopCapturer,
  webContents,
  nativeTheme,
  type Event,
  type Cookie,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type WebFrameMain,
} from "electron";
// electron-updater is CommonJS; its named exports are lazy getters that Node's
// ESM-CJS interop cannot statically detect, so a named import (`import {
// autoUpdater }`) resolves at compile time but THROWS at runtime in this ESM
// main process. Default-import the module object and destructure instead.
import electronUpdater from "electron-updater";
import { EmbeddedBrowser, browserPairing } from "./embedded-browser.js";
import { parseBrowserTheme } from "./browser-theme.js";
import { defaultTitleBarOverlay, titleBarOverlayFromTheme } from "./title-bar-overlay.js";

const embeddedBrowser = new EmbeddedBrowser({ getDockWindow: () => ensureWindow() });
let browserIdentityChanging = false;

import { DeploymentAccounts, TargetOperations, deploymentKey, deploymentAccountKey, type AccountTarget, type SavedDeploymentAccount } from "./deployment-accounts.js";
import { validateGatewayTarget } from "./gateway-target.js";
import { bundledDefaultForRuntime, resolveConfig } from "./config.js";
import {
  AWAKE_BRIAN_FILE_NAME,
  BRIAN_POSITION_FILE_NAME,
  clampBrianPosition,
  parseBrianPosition,
  parseAwakeBrianPreference,
  serializeBrianPosition,
  serializeAwakeBrianPreference,
  type BrianPosition,
} from "./awake-brian.js";
import {
  DEFAULT_LOCAL_APP_URL,
  cloudTarget,
  TARGET_FILE_NAME,
  desktopConfigUrl,
  healthUrl,
  localMintUrl,
  localTarget,
  parseDesktopConfig,
  parseDesktopPublicConfig,
  parsePersistedTarget,
  serializePersistedTarget,
  targetWindowTitle,
  type DeclaredDesktopConfig,
  type DesktopPublicConfig,
  type TargetAuth,
  type TargetKind,
} from "./target-store.js";
import {
  INITIAL_UPDATE_STATE,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_INITIAL_CHECK_DELAY_MS,
  UPDATE_AUTO_INSTALL_PROBE_MS,
  describeUpdateState,
  reduceUpdateState,
  rendererUpdateStatus,
  shouldAutoInstall,
  shouldCheckOnOpen,
  shouldCheckInState,
  shouldEnableAutoUpdate,
  type UpdateEvent,
  type UpdateState,
} from "./auto-update.js";
import {
  classifyNavigation,
  decideLoginAction,
  decideLoginRecoveryAction,
  decideRedirectAction,
  parseRefreshBounce,
  decideLoadFailureAction,
  shouldAttemptLocalMint,
  shouldMintLocalSessionBeforeLoad,
} from "./window-policy.js";
import {
  isAllowedGatewayNavigation,
  hasReturnedToProtectedOrigin,
  isHealthyDocument,
  probeExpectedJson,
  type GatewayProbeFetch,
} from "./gateway-auth.js";
import { parseNavigationDeepLink, parseUseBrianDeepLink } from "./deep-link.js";
import { authorizeDeploymentDestination } from "./deployment-link-transport.js";
import {
  LinkNavigationCoordinator,
  parsePendingLinkNavigation,
  serializePendingLinkNavigation,
  type LinkNavigationDisplayState,
  type PendingLinkNavigation,
} from "./link-navigation.js";
import {
  bridgeBundledCorsHeaders,
  shouldBridgeBundledCors,
} from "./bundled-cors.js";
import { quickCaptureUrl, recordTargetUrl } from "./quick-capture.js";
import {
  chatWindowSurvivesIdentityChange,
  companionClickFollowsChatBlur,
  desktopChatRoute,
  nativeUseBrianTarget,
  parseCompanionState,
  workspaceIdFromDesktopRoute,
  type ChatWindowIdentityTransition,
  type CompanionState,
} from "./desktop-chat.js";
import {
  captureSourceSnapshot,
  CapturePreparations,
  isTrustedCaptureOrigin,
  parseDisplayCaptureIntent,
  resolveDisplayCapture,
} from "./system-audio-policy.js";
import { windowsAppUserModelId } from "./app-identity.js";
import { buildAppMenu } from "./menu.js";
import {
  buildUninstallScript,
  collectUninstallPaths,
  resolveBundlePath,
} from "./uninstall.js";
import {
  generatePkcePair,
  buildDesktopAuthStartUrl,
  buildLoopbackRedirectUri,
  buildSignedInPageUrl,
  generateStateNonce,
  parseAuthCallback,
  parseLoopbackCallback,
  exchangeCode,
  mintLocalDesktopSession,
  refreshLocalDesktopSession,
  type LocalSessionResponse,
  refreshSession,
  shouldRefreshSession,
  SESSION_REFRESH_CHECK_INTERVAL_MS,
  buildSessionCookies,
  serializePendingVerifier,
  parseAuthReturnIntent,
  type AuthReturnIntent,
  parseAuthDestinationBinding,
  type AuthDestinationBinding,
  parsePendingVerifier,
  type DesktopSession,
} from "./desktop-auth.js";
import {
  parseConnectRequest,
  generateConnectorNonce,
  buildDesktopConnectorState,
  buildConnectorAuthorizeUrl,
  buildConnectorConnectedPageUrl,
  buildConnectorsReturnPath,
  exchangeAndStore,
} from "./desktop-connector-oauth.js";
import {
  parseAccountStore,
  parseAccountDir,
  parseUserCookieValue,
  upsertAccountDir,
  stashAndAddAccount,
  applySwitchRotation,
  rotateActiveInStore,
  pruneAccount,
  planActiveLogout,
  buildAccountStoreCookies,
  MAX_ACCOUNTS,
  type AccountStore,
  type AccountDirEntry,
  type AccountCredential,
} from "./desktop-accounts.js";
import {
  type TokenCipher,
  type StoredTokens,
  encryptBlob,
  decryptTokens,
  parseStoredTokens,
  serializeTokens,
  serializeRendererTokens,
} from "./desktop-token-store.js";
import {
  AccessOAuthError,
  accessAuthorizationForUrl,
  accessGrantMatchesApp,
  buildAccessAuthorizationUrl,
  buildAccessLoopbackRedirectUri,
  classifyDesktopConfigAccessResponse,
  discoverAccessOAuth,
  exchangeAccessCode,
  isAccessGrantExpiring,
  parseAccessGrant,
  parseAccessLoopbackCallback,
  refreshAccessGrant,
  registerAccessClient,
  serializeAccessGrant,
  type CloudflareAccessGrant,
} from "./cloudflare-access-oauth.js";
import { registerFirefoxNativeHost } from "./firefox-native-registration.js";
import {
  findFirefoxExecutable,
  firefoxExecutableCandidates,
  firefoxProfilesRoots,
  launchFirefoxForControl,
  waitForFirefoxRemoteEndpoint,
} from "./firefox-launcher.js";

const { autoUpdater } = electronUpdater;

const __dirname = dirname(fileURLToPath(import.meta.url));
const SIRI_SHORTCUT_TEMPLATE_NAME = "Use Brian.shortcut";

function siriShortcutTemplatePath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, "siri", SIRI_SHORTCUT_TEMPLATE_NAME)
    : join(
        __dirname,
        "..",
        "native",
        "siri-companion",
        SIRI_SHORTCUT_TEMPLATE_NAME,
      );
}

/**
 * The persisted target record (§2.1 of docs/plans/consumer-local-experience.md;
 * see target-store.ts): read synchronously BEFORE the config resolves so the
 * whole process — window, policy closures, keep-alive, menus — is born on one
 * target. Switching rewrites the file and replaces the account window after
 * outstanding target work has settled.
 */
function targetFile(): string {
  return join(app.getPath("userData"), TARGET_FILE_NAME);
}

function readPersistedTargetRaw(): string | null {
  try {
    return readFileSync(targetFile(), "utf8");
  } catch {
    return null;
  }
}

// Release binaries always prefer the installed renderer. Development keeps
// the remote shell default for fast iteration; USEBRIAN_BUNDLED explicitly
// overrides either direction for QA/compatibility.
let cfg = resolveConfig(
  process.env,
  readPersistedTargetRaw(),
  bundledDefaultForRuntime(app.isPackaged),
);
const targetOperations = new TargetOperations();
let changingTarget = false;
let selectingAccount = false;
let connectingDeployment = false;
let removingAccount = false;
const accountDialogRenderers = new Set<number>();
const sessionGuardRenderers = new Set<number>();
function accountTarget(): AccountTarget {
  return { kind: cfg.target, appUrl: cfg.appUrl, apiUrl: cfg.apiUrl, auth: cfg.targetAuth, publicConfig: cfg.publicConfig };
}
/** Browser storage and gateway cookies are isolated by deployment in both modes. */
function targetSession(target = accountTarget()) {
  const key = createHash("sha256").update(deploymentKey(target)).digest("hex");
  return session.fromPartition(`persist:deployment-${key}`);
}
const isDev = !app.isPackaged;

const PRELOAD_PATH = join(__dirname, "preload.cjs");
const PET_PRELOAD_PATH = join(__dirname, "pet-preload.cjs");
const BRIAN_PET_PAGE = join(__dirname, "brian-pet.html");
/**
 * The offline landing — shown (instead of the main app account view) when a signed-in
 * user's main-frame load fails for lack of network. Keeps the session intact and
 * auto-reconnects. See `showOffline` + "Offline resilience" in the spec.
 */
const OFFLINE_PAGE = join(__dirname, "offline.html");
/**
 * The bundled SPA index (Phase 4, docs/plans/canvas-desktop-bundled-offline.md).
 * Package scripts rebuild the client export into `renderer/` before
 * electron-builder. Development may omit it and fall back to the remote app.
 * Combined with `cfg.bundled`, this gates loadFile vs loadURL.
 */
const BUNDLE_INDEX = join(__dirname, "..", "renderer", "index.html");
const LINK_RECOVERY_PAGE = join(__dirname, "..", "renderer", "link-recovery.html");

const AUTH_COOKIE_NAMES = ["access_token", "refresh_token", "user"] as const;
/**
 * The saved-account cookies (mirroring the web's `.usebrian.ai` store) the shell
 * keeps in its own host-only jar. Kept SEPARATE from `AUTH_COOKIE_NAMES`:
 * `signOut()` clears these too, but the per-tick keep-alive must NOT, or it would
 * wipe every saved account on each refresh. See `apps/app-desktop/desktop-accounts.ts`.
 */
const ACCOUNT_STORE_COOKIE_NAMES = ["accounts_store", "accounts_dir"] as const;

/** Outcome of a multi-account switch, surfaced to the renderer's inline error. */
type SwitchResult = { ok: true } | { ok: false; error: "switch" | "reauth" };

type MainAccountView = {
  host: BaseWindow;
  webContents: Electron.WebContents;
  isDestroyed: () => boolean;
};
type AppPage = MainAccountView | BrowserWindow;
const nativeWindow = (page: AppPage): BaseWindow => "host" in page ? page.host : page;

let mainWindow: MainAccountView | null = null;
let tray: Tray | null = null;
let brianPetWindow: BrowserWindow | null = null;
let desktopChatWindow: BrowserWindow | null = null;
/**
 * The Nearby window's load state: the route it should end on, whether a load is
 * in flight, whether it has shown the app, and follow-ups that run once the
 * latest route has loaded. Owned by `loadDesktopChat`.
 */
type DesktopChatLoad = { win: BrowserWindow; route: string; inFlight: boolean; loaded: boolean; after: Array<() => void> };
let desktopChatLoad: DesktopChatLoad | null = null;
let awakeBrianBlockerId: number | null = null;
let keepBrianAwake = false;
let lastWorkspaceId: string | null = null;
let lastAssistantId: string | null = null;
let desktopChatBlurredAt = 0;
let brianPetPosition: BrianPosition | null = null;
let brianPetDragOffset: BrianPosition | null = null;
/** The PKCE verifier for an in-flight sign-in; held until the callback returns. */
let pendingVerifier: string | null = null;
let pendingAuthIntent: AuthReturnIntent | undefined;
let pendingAuthDestination: AuthDestinationBinding | undefined;
let authGeneration = 0;
let authExchangeAbort: AbortController | null = null;
let credentialGeneration = 0;
let authStartUrl: string | null = null;
type NativeSignInOptions = { addAccount?: boolean; userId?: string; destination?: AccountTarget };
let authLastOptions: NativeSignInOptions = {};
let signInState: { phase: "idle" | "browser" | "exchanging" | "error"; appUrl?: string } = { phase: "idle" };
function publishSignInState(phase: typeof signInState.phase, appUrl = pendingAuthDestination?.target.appUrl ?? cfg.appUrl): void {
  signInState = { phase, ...(phase !== "idle" ? { appUrl } : {}) };
  for (const win of [mainWindow, desktopChatWindow]) if (win && !win.isDestroyed() && isAppPage(win)) {
    win.webContents.send("Use Brian:sign-in-state", signInState);
  }
}
function openSignInBrowser(url: string): void {
  const generation = authGeneration; const target = cfg;
  const failed = () => { if (generation === authGeneration && target === cfg) cancelSignIn("error"); };
  try { void Promise.resolve(shell.openExternal(url)).catch(failed); } catch { failed(); }
}
function cancelSignIn(phase: "idle" | "error" = "idle"): void {
  const appUrl = pendingAuthDestination?.target.appUrl ?? cfg.appUrl;
  ++authGeneration;
  authExchangeAbort?.abort(); authExchangeAbort = null;
  closeAuthServer(); clearPersistedVerifier();
  pendingVerifier = null; pendingAuthIntent = undefined; pendingAuthDestination = undefined; pendingAddAccount = false; authStartUrl = null;
  publishSignInState(phase, appUrl);
}
/** Whether the in-flight sign-in adds a second account (stash) vs replaces the active one. */
let pendingAddAccount = false;
/** The loopback-callback nonce for an in-flight sign-in (CSRF guard). */
let pendingState: string | null = null;
/** The ephemeral `127.0.0.1` server receiving the sign-in code (RFC 8252 §7.3). */
let authServer: Server | null = null;
/** Auto-teardown for an abandoned sign-in's loopback server. */
let authServerTimer: ReturnType<typeof setTimeout> | null = null;
/** The ephemeral `127.0.0.1` server receiving an in-flight connector-connect code. */
let connectorServer: Server | null = null;
let connectorAttempt = 0;
/** Auto-teardown for an abandoned connector-connect loopback server. */
let connectorServerTimer: ReturnType<typeof setTimeout> | null = null;
/** A deep link / auth callback delivered before the window exists (macOS cold-start). */
let pendingUrl: string | null = null;
/**
 * Latest spoken Siri payload, kept out of web URLs and consumed once by the
 * main renderer. A newer invocation while the app is opening supersedes a
 * request that has not reached chat yet.
 */
let pendingUseBrianPrompt: string | null = null;
/** A Nearby Use Brian request waiting for trusted workspace context. */
let pendingNearbyUseBrian = false;
/** Renderer-picked capture source for the NEXT display-media grant (one-shot). */
let requestedCaptureSourceId: string | null = null;
const capturePreparations = new CapturePreparations<WebFrameMain>();
/** The isolated, shared-session browser used for an interactive deployment gateway. */
let gatewayWindow: BrowserWindow | null = null;
/** One gateway login at a time; concurrent challenged requests wait for this result. */
let gatewayAuthInFlight: Promise<boolean> | null = null;
/** Origin and partition being authenticated; other contexts queue behind it. */
let gatewayAuthOrigin: string | null = null;
let gatewayAuthSession: ReturnType<typeof targetSession> | null = null;
/** Protected target currently being validated from the local-target chooser. */
let pendingLocalGatewayUrl: string | null = null;
/** The edge grant stays main-process-only; the renderer never receives it. */
let activeAccessGrant: CloudflareAccessGrant | null = null;
/** Startup discovered that the persisted remote target needs a new Access grant. */
let accessReauthorizationNeeded = false;

const GATEWAY_RECHECK_INTERVAL_MS = 1000;

function awakeBrianFile(): string {
  return join(app.getPath("userData"), AWAKE_BRIAN_FILE_NAME);
}

function brianPositionFile(): string {
  return join(app.getPath("userData"), BRIAN_POSITION_FILE_NAME);
}

try {
  keepBrianAwake = parseAwakeBrianPreference(readFileSync(awakeBrianFile(), "utf8"));
} catch {
  keepBrianAwake = false;
}
try {
  brianPetPosition = parseBrianPosition(readFileSync(brianPositionFile(), "utf8"));
} catch {
  brianPetPosition = null;
}

/** Electron-session transport: HttpOnly deployment-gateway cookies stay on-device. */
function authenticatedSessionFetch(input: string, init: RequestInit): Promise<Response> {
  const authorization = accessAuthorizationForUrl(activeAccessGrant, input);
  const headers = new Headers(init.headers);
  if (authorization) headers.set("Authorization", authorization);
  return targetSession().fetch(input, { ...init, headers, credentials: "include" });
}

type GatewayContext = { session: ReturnType<typeof targetSession>; fetch: typeof authenticatedSessionFetch };
function gatewayContext(target = accountTarget(), grant: CloudflareAccessGrant | null = activeAccessGrant): GatewayContext {
  const jar = targetSession(target);
  return { session: jar, fetch: (input, init) => {
    const headers = new Headers(init.headers);
    const authorization = accessAuthorizationForUrl(grant, input);
    if (authorization) headers.set("Authorization", authorization);
    return jar.fetch(input, { ...init, headers, credentials: "include" });
  } };
}

const gatewayProbeFetch: GatewayProbeFetch = authenticatedSessionFetch;

/**
 * Stop at the app's owner-session redirect. Electron session.fetch rejects a
 * manual redirect and hides its response; net.request exposes the redirect
 * event while Chromium writes HttpOnly cookies into the deployment jar.
 */
async function requestLocalSessionRoute(target: AccountTarget, input: string, init: RequestInit): Promise<LocalSessionResponse> {
  const appOrigin = new URL(target.appUrl).origin;
  if (new URL(input).origin !== appOrigin) throw new Error("Local session request left its app origin");
  const jar = targetSession(target);
  const grant = await usableAccessGrantFor(target.appUrl);
  return new Promise((resolve, reject) => {
    const issued = new Map<string, Cookie>();
    const key = (cookie: Cookie) => JSON.stringify([cookie.name, cookie.domain, cookie.path]);
    const onCookie = (_event: Event, cookie: Cookie, _cause: string, removed: boolean) => {
      if (!removed && AUTH_COOKIE_NAMES.includes(cookie.name as typeof AUTH_COOKIE_NAMES[number])) issued.set(key(cookie), cookie);
    };
    jar.cookies.on("changed", onCookie);
    const request = net.request({ url: input, method: init.method ?? "GET", session: jar, useSessionCookies: true, redirect: "manual" });
    let settled = false;
    const cleanup = () => { clearTimeout(timer); jar.cookies.removeListener("changed", onCookie); };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      request.abort();
      reject(error);
    };
    const finish = (status: number, headers: Record<string, string | string[] | undefined>, body: string) => {
      if (settled) return;
      settled = true; // The expected manual-redirect cancellation is now harmless.
      const header = (name: string) => {
        const value = headers[name];
        return Array.isArray(value) ? value[0] ?? null : value ?? null;
      };
      void jar.cookies.get({ url: target.appUrl }).then((cookies) => {
        const fresh = cookies.filter((cookie) => issued.get(key(cookie))?.value === cookie.value);
        cleanup();
        resolve({ status, location: header("location"), contentType: header("content-type"), body, cookies: fresh });
      }, (error) => { cleanup(); reject(error); });
    };
    const timer = setTimeout(() => fail(new Error("Local session request timed out")), 30_000);
    request.on("redirect", (status, _method, location, headers) => {
      finish(status, { ...headers, location }, "");
      request.abort(); // Never follow, including a gateway's cross-origin login.
    });
    request.on("response", (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 64 * 1024) { fail(new Error("Local session response was too large")); return; }
        chunks.push(chunk);
      });
      response.on("error", fail);
      response.on("end", () => finish(response.statusCode, response.headers, Buffer.concat(chunks).toString("utf8")));
    });
    request.on("error", fail);
    const headers = new Headers(init.headers);
    const authorization = accessAuthorizationForUrl(grant, input);
    if (authorization) headers.set("Authorization", authorization);
    headers.forEach((value, name) => request.setHeader(name, value));
    if (typeof init.body === "string") request.write(init.body);
    request.end();
  });
}

/** Keep app cookies usable after a gateway/network failure, including thin mode. */
const localSessionExchanges = new Map<string, Promise<unknown>>();
function exchangeLocalSession(target: AccountTarget, refreshToken?: string, preserveCookies = false): Promise<DesktopSession | null> {
  const key = deploymentKey(target);
  const previous = localSessionExchanges.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(() => performLocalSessionExchange(target, refreshToken, preserveCookies));
  localSessionExchanges.set(key, run);
  void run.then(() => { if (localSessionExchanges.get(key) === run) localSessionExchanges.delete(key); },
    () => { if (localSessionExchanges.get(key) === run) localSessionExchanges.delete(key); });
  return run;
}

async function performLocalSessionExchange(target: AccountTarget, refreshToken: string | undefined, preserveCookies: boolean): Promise<DesktopSession | null> {
  const jar = targetSession(target);
  const previous = (await jar.cookies.get({ url: target.appUrl }))
    .filter((cookie) => AUTH_COOKIE_NAMES.includes(cookie.name as typeof AUTH_COOKIE_NAMES[number]));
  const clear = async () => {
    for (const cookie of await jar.cookies.get({ url: target.appUrl })) {
      if (AUTH_COOKIE_NAMES.includes(cookie.name as typeof AUTH_COOKIE_NAMES[number])) {
        await jar.cookies.remove(new URL(cookie.path ?? "/", target.appUrl).href, cookie.name);
      }
    }
  };
  const restore = async () => {
    await clear();
    for (const cookie of previous) {
      await jar.cookies.set({ url: target.appUrl, name: cookie.name, value: cookie.value,
        ...(cookie.hostOnly ? {} : { domain: cookie.domain }), path: cookie.path,
        secure: cookie.secure, httpOnly: cookie.httpOnly, sameSite: cookie.sameSite,
        ...(cookie.session ? {} : { expirationDate: cookie.expirationDate }) });
    }
  };
  try {
    if (refreshToken !== undefined) {
      // Remove every refresh-cookie twin so the selected saved account wins.
      for (const cookie of previous.filter((value) => value.name === "refresh_token")) {
        await jar.cookies.remove(new URL(cookie.path ?? "/", target.appUrl).href, cookie.name);
      }
      await jar.cookies.set({ url: target.appUrl, name: "refresh_token", value: refreshToken,
        httpOnly: true, secure: new URL(target.appUrl).protocol === "https:", sameSite: "lax", path: "/" });
    }
    const fetchRoute = (input: string, init: RequestInit) => requestLocalSessionRoute(target, input, init);
    const result = refreshToken === undefined
      ? await mintLocalDesktopSession(target.appUrl, fetchRoute)
      : await refreshLocalDesktopSession(target.appUrl, fetchRoute);
    // A saved-account preflight must not install its session before the switch
    // commits. Rejection also leaves the current jar for the caller to decide.
    if (preserveCookies || !result) await restore();
    return result;
  } catch (error) {
    await restore();
    throw error;
  }
}

/** OSS always uses app-web's authorized internal hop; PKCE keeps its API contract. */
function refreshSessionForTarget(target: AccountTarget, refreshToken: string, preserveCookies = false): Promise<DesktopSession | null> {
  return targetOperations.run(() => target.auth === "local-session"
    ? exchangeLocalSession(target, refreshToken, preserveCookies)
    : refreshSession(target.apiUrl, refreshToken, target.kind === "local"
      ? (input, init) => targetSession(target).fetch(input, { ...init, credentials: "include" })
      : undefined));
}


/**
 * Authenticate an arbitrary HTTP gateway without knowing its provider, domains,
 * or cookie names. Success means the caller's original endpoint contract passes.
 */
function authenticateGateway(
  protectedUrl: string,
  validate: () => Promise<boolean>,
  context: GatewayContext,
): Promise<boolean> {
  const protectedOrigin = new URL(protectedUrl).origin;
  console.log(`[gateway-auth] opening authentication for ${protectedOrigin}`);
  if (gatewayAuthInFlight) {
    if (gatewayAuthOrigin === protectedOrigin && gatewayAuthSession === context.session) return gatewayAuthInFlight;
    const pending = gatewayAuthInFlight;
    return pending.then(() => authenticateGateway(protectedUrl, validate, context));
  }
  gatewayAuthOrigin = protectedOrigin;
  gatewayAuthSession = context.session;

  const run = new Promise<boolean>((resolveAuth) => {
    const win = new BrowserWindow({
      width: 560,
      height: 760,
      title: "Authenticate to Local Brain",
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        session: context.session,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        devTools: false,
        spellcheck: false,
      },
    });
    gatewayWindow = win;

    let settled = false;
    let checking = false;
    const timer = setInterval(() => void checkAccess(), GATEWAY_RECHECK_INTERVAL_MS);

    const finish = (authenticated: boolean): void => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      if (gatewayWindow === win) gatewayWindow = null;
      resolveAuth(authenticated);
      if (!win.isDestroyed()) win.destroy();
    };

    const checkAccess = async (): Promise<void> => {
      if (settled || checking) return;
      checking = true;
      try {
        if (await validate()) {
          console.log(`[gateway-auth] authenticated ${protectedOrigin}`);
          finish(true);
        }
      } catch {
        // The gateway or IdP is still navigating/offline; the next check retries.
      } finally {
        checking = false;
      }
    };

    const enforceNavigation = (event: Event, url: string): void => {
      if (!isAllowedGatewayNavigation(url, protectedUrl)) event.preventDefault();
    };

    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", enforceNavigation);
    win.webContents.on("will-redirect", enforceNavigation);
    win.webContents.on("did-finish-load", () => void checkAccess());
    win.webContents.on("did-navigate", (_event, url, statusCode) => {
      console.log(`[gateway-auth] navigated ${statusCode} ${url}`);
      // Returning from an IdP to the protected origin proves the outer
      // gateway session was established. Close this browser immediately;
      // the caller still re-probes desktop-config and /health before it can
      // persist or load the target, so a same-origin 404 is never accepted
      // as a healthy Brian deployment.
      if (hasReturnedToProtectedOrigin(url, protectedUrl)) {
        console.log(`[gateway-auth] returned to protected origin ${protectedOrigin}`);
        finish(true);
        return;
      }
      void checkAccess();
    });
    win.once("ready-to-show", () => focusWindow(win));
    win.on("closed", () => finish(false));

    void win.webContents.loadURL(protectedUrl).catch((err) => {
      if (!settled) console.warn("Gateway authentication page failed to load:", err);
    });
  });

  gatewayAuthInFlight = run;
  void run.finally(() => {
    if (gatewayAuthInFlight === run) {
      gatewayAuthInFlight = null;
      gatewayAuthOrigin = null;
      gatewayAuthSession = null;
    }
  });
  return run;
}

function ignoreAbortedLoad(label: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes("ERR_ABORTED") || (err as { code?: number })?.code === -3) return;
  console.warn(`${label} failed to load:`, err);
}

// ── Window ─────────────────────────────────────────────────────

/**
 * Drag-region safety net. In a frameless window, a CSS `-webkit-app-region:
 * drag` element is an OS window-drag handle, so it swallows `mousedown` — the
 * element still shows `:hover` (the cursor moves over it) but **clicks never
 * fire**, which reads as "hoverable but not clickable". app-web opts its own
 * chrome's interactive descendants back out, but a non-doc page (the `/teams`
 * picker, `/login`) or an older deployed build can leave a draggable area over
 * real controls. We force every interactive element to opt out, app-wide, on
 * every load — a click is then always a click, while non-interactive chrome
 * stays draggable. Mirrors app-web's own `[data-doc-chrome] :is(button, a, …)`
 * rule, generalized so the shell never depends on the page tagging perfectly.
 */
const DESKTOP_CHROME_SAFETY_CSS = `
  ${process.platform === "darwin" ? "" : ":root { --doc-titlebar-lights: 0rem !important; }"}
  a, button, input, textarea, select, label, summary,
  [role="button"], [role="link"], [role="menuitem"], [role="tab"],
  [role="option"], [contenteditable], [data-no-drag] {
    -webkit-app-region: no-drag !important;
  }
`;

function createAccountFrame(): BaseWindow {
  const host = new BaseWindow({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    title: app.name,
    // macOS: frameless window with inset traffic lights — app-web draws its own
    // chrome and insets for the lights (app-web globals.css `.is-canvas-desktop`).
    // Windows: no OS title bar or menu bar; Windows draws only min/max/close as a
    // window-controls overlay over app-web's top row, which insets by
    // `env(titlebar-area-*)` (`.is-canvas-desktop-win`). The menu stays
    // installed for its accelerators. Linux keeps the standard OS frame.
    // See docs/architecture/features/app-desktop.md → "Windows title bar".
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const } : {}),
    ...(process.platform === "win32"
      ? {
          titleBarStyle: "hidden" as const,
          titleBarOverlay: defaultTitleBarOverlay(nativeTheme.shouldUseDarkColors),
          autoHideMenuBar: true,
        }
      : {}),
    backgroundColor: "#ffffff",
    // A remote page can stall before ready-to-show, which otherwise leaves the
    // tray process alive with no window for the user to recover.
    show: true,
  });
  host.on("focus", () => {
    checkForUpdatesOnOpen();
    const page = mainWindow;
    if (page?.host === host && !page.isDestroyed() && !embeddedBrowser.isDockedFocused()) page.webContents.focus();
  });
  host.on("close", (event) => {
    const page = mainWindow;
    if (page?.host !== host || page.isDestroyed()) return;
    event.preventDefault();
    void retireAccountView(page).then((closed) => { if (closed && !host.isDestroyed()) host.close(); });
  });
  host.on("closed", () => {
    const page = mainWindow;
    if (page?.host !== host) return;
    mainWindow = null;
    if (!page.webContents.isDestroyed()) page.webContents.close();
    embeddedBrowser.dispose();
    destroyRecorderOverlay();
  });
  return host;
}

/** Each account gets an independent renderer inside the existing native frame. */
function createWindow(initialLoad: { useBrian?: boolean; route?: string; linkRequestId?: string } = {}, host = createAccountFrame()): MainAccountView {
  const view = new WebContentsView({
    webPreferences: {
      preload: PRELOAD_PATH,
      session: targetSession(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      // Bundled mode only: tell the preload to expose the Bearer token bridge.
      // Absent in the thin shell, so its `isDesktopAuth()` stays false (cookies).
      additionalArguments: [
        ...(cfg.bundled ? ["--usebrian-bundled"] : []),
        ...(cfg.target === "local" ? ["--usebrian-local-target"] : []),
      ],
    },
  });
  host.setContentView(view);
  host.setTitle(app.name);
  const contents = view.webContents;
  const win: MainAccountView = { host, webContents: contents, isDestroyed: () => host.isDestroyed() || contents.isDestroyed() };
  const rendererId = contents.id;
  contents.once("dom-ready", () => {
    if (!win.isDestroyed() && host.isFocused() && !embeddedBrowser.isDockedFocused()) contents.focus();
  });

  // Re-apply the chrome safety net (see DESKTOP_CHROME_SAFETY_CSS) on every
  // full load, so controls on the loaded page can never be silently turned into
  // window-drag handles that eat clicks. insertCSS persists across the page's
  // own SPA navigations, so re-applying per full load is enough.
  win.webContents.on("did-finish-load", () => {
    if (!win.webContents.isDestroyed()) void win.webContents.insertCSS(DESKTOP_CHROME_SAFETY_CSS);
    if (cfg.target === "local") void detectLoadedGatewayChallenge(win);
    rememberWorkspace(win);
  });

  win.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) { accountDialogRenderers.delete(win.webContents.id); sessionGuardRenderers.delete(win.webContents.id); }
  });
  contents.once("destroyed", () => {
    accountDialogRenderers.delete(rendererId);
    sessionGuardRenderers.delete(rendererId);
    if (!changingTarget && mainWindow === win && !host.isDestroyed()) host.close();
  });
  win.webContents.on("did-navigate", () => rememberWorkspace(win));
  win.webContents.on("did-navigate-in-page", () => rememberWorkspace(win));

  // The native frame has its own title, independent of the account document.
  contents.on("page-title-updated", (_event, title) => {
    if (!win.isDestroyed()) host.setTitle(targetWindowTitle(title, { kind: cfg.target, label: cfg.targetLabel }));
  });
  if (cfg.target === "local") {
    // A hosted-edition brain 404s the local-owner mint (the trigger route only
    // mounts local+oss) — a 404 page isn't a load failure, so did-fail-load
    // never fires. Catch it here and explain, instead of stranding the user on
    // a bare 404.
    win.webContents.on("did-navigate", (_event, url, httpResponseCode) => {
      if (httpResponseCode === 404 && url.startsWith(localMintUrl(cfg.appUrl))) {
        showLocalDown(win, "auth");
      }
    });
  }

  // Outbound links and untrusted origins open in the system browser; sign-in
  // navigations route per target (cloud first recovers an existing refresh
  // session, otherwise PKCE; local uses the local-owner session mint); the app
  // frame stays pinned to the app origin.
  win.webContents.setWindowOpenHandler(({ url }) => {
    const login = decideLoginAction(url, { auth: cfg.targetAuth, appOrigin: cfg.appOrigin });
    if (login === "pkce") void recoverCloudSessionOrSignIn(currentTrustedAppUrl(win));
    else if (login === "local-session") void mintLocalSession();
    else void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", handleNavigation);
  win.webContents.on("will-redirect", handleRedirect);

  // Never leave a blank window on a main-frame load failure. A SIGNED-IN user
  // (a refresh token in the jar, or bundled safeStorage tokens) whose load fails
  // for lack of network gets the offline landing + auto-retry, never the sign-in
  // landing — a network blip is not a sign-out. Only a user with no session goes
  // to sign-in. The verdict is
  // the pure `decideLoadFailureAction`; this just enacts it. `-3` (ERR_ABORTED)
  // and our own `file:` landing are handled inside the helper.
  win.webContents.on("did-fail-load", (_e, errorCode, _desc, failedUrl, isMainFrame) => {
    void (async () => {
      const context = cfg;
      const hasSession = await hasPersistedSession();
      if (context !== cfg || win.isDestroyed()) return;
      switch (
        decideLoadFailureAction({ errorCode, isMainFrame, failedUrl, hasSession, target: cfg.target })
      ) {
        case "ignore":
          return;
        case "show-window":
          host.show();
          return;
        case "offline-retry":
          showOffline(win);
          return;
        case "local-unreachable":
          showLocalDown(win);
          return;
        case "signin":
          promptSignIn();
          return;
      }
    })();
  });

  if (accessReauthorizationNeeded && cfg.target === "local") {
    void loadApp(win, { accountEntry: "access" }).then(() => {
      win.webContents.send("Use Brian:choose-deployment", cfg.appUrl);
    });
  } else {
    void loadApp(win, initialLoad);
  }
  return win;
}

// ── Brian companion ───────────────────────────────────────────

const BRIAN_PET_WIDTH = 150;
const BRIAN_PET_HEIGHT = 154;
const BRIAN_PET_GUTTER = 18;
const DESKTOP_CHAT_WIDTH = 436;
const DESKTOP_CHAT_HEIGHT = 640;

function isAppPage(win: AppPage): boolean {
  try {
    const current = new URL(win.webContents.getURL());
    if (current.origin === cfg.appOrigin) return true;
    return existsSync(BUNDLE_INDEX) && current.protocol === "file:" && current.host === "" &&
      current.pathname === pathToFileURL(BUNDLE_INDEX).pathname;
  } catch {
    return false;
  }
}

function rememberWorkspace(win: AppPage): void {
  if (win.isDestroyed() || !isAppPage(win)) return;
  try {
    const current = new URL(win.webContents.getURL());
    const route = current.protocol === "file:" ? current.hash.slice(1) : current.pathname;
    const workspaceId = workspaceIdFromDesktopRoute(route);
    if (workspaceId && workspaceId !== lastWorkspaceId) {
      lastWorkspaceId = workspaceId;
      lastAssistantId = null;
    }
  } catch {
    // A transient blank or malformed navigation cannot replace the last target.
  }
}

function notifyUseBrian(win: AppPage): void {
  if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send("Use Brian:use-brian");
  }
}

function messageBrian(opts: { forceOpen?: boolean; useBrian?: boolean } = {}): void {
  // Never open a chat renderer under an identity that is being replaced; the
  // replacement main window supplies fresh context for a queued request.
  if (browserIdentityChanging || changingTarget) {
    if (opts.useBrian) pendingNearbyUseBrian = true;
    return;
  }
  if (!lastWorkspaceId) {
    if (opts.useBrian) pendingNearbyUseBrian = true;
    return;
  }
  if (desktopChatWindow && !desktopChatWindow.isDestroyed()) {
    if (desktopChatWindow.isVisible() && !opts.forceOpen) {
      desktopChatWindow.hide();
      return;
    }
    if (
      !opts.forceOpen &&
      companionClickFollowsChatBlur(Date.now(), desktopChatBlurredAt)
    ) {
      return;
    }
    positionDesktopChat();
    desktopChatWindow.show();
    desktopChatWindow.focus();
    desktopChatWindow.webContents.focus();
    if (opts.useBrian) {
      notifyUseBrian(desktopChatWindow);
      if (desktopChatWindow.webContents.isLoadingMainFrame()) {
        desktopChatWindow.webContents.once("did-finish-load", () => {
          if (
            desktopChatWindow &&
            !desktopChatWindow.isDestroyed() &&
            pendingUseBrianPrompt !== null
          ) {
            notifyUseBrian(desktopChatWindow);
          }
        });
      }
    }
    return;
  }

  const win = new BrowserWindow({
    width: DESKTOP_CHAT_WIDTH,
    height: DESKTOP_CHAT_HEIGHT,
    title: "Message Brian",
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: "#00000000",
    show: false,
    webPreferences: {
      preload: PRELOAD_PATH,
      session: targetSession(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      additionalArguments: [
        ...(cfg.bundled ? ["--usebrian-bundled"] : []),
        ...(cfg.target === "local" ? ["--usebrian-local-target"] : []),
      ],
    },
  });
  desktopChatWindow = win;
  positionDesktopChat();
  publishCompanionState({ phase: "loading" });
  win.setAlwaysOnTop(true, "floating");
  // Keep the app's foreground process type (Dock icon and native menus).
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });

  win.once("ready-to-show", () => {
    if (win.isDestroyed()) return;
    win.show();
    win.focus();
    win.webContents.focus();
  });
  win.webContents.on("did-finish-load", () => {
    if (!win.webContents.isDestroyed()) {
      void win.webContents.insertCSS(DESKTOP_CHROME_SAFETY_CSS);
      if (opts.useBrian && pendingUseBrianPrompt !== null) notifyUseBrian(win);
    }
  });
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type === "keyDown" && input.key === "Escape") {
      event.preventDefault();
      win.hide();
    }
  });
  win.on("blur", () => {
    if (win.isDestroyed() || !win.isVisible()) return;
    desktopChatBlurredAt = Date.now();
    win.hide();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    try {
      const target = new URL(url);
      const trusted =
        target.origin === cfg.appOrigin ||
        (bundledAvailable() && target.pathname === pathToFileURL(BUNDLE_INDEX).pathname);
      if (trusted) return;
    } catch {
      // Reject malformed navigation below.
    }
    event.preventDefault();
    void shell.openExternal(url);
  });
  win.on("closed", () => {
    if (desktopChatWindow === win) desktopChatWindow = null;
    if (desktopChatLoad?.win === win) desktopChatLoad = null;
    desktopChatBlurredAt = 0;
    publishCompanionState({ phase: "idle" });
  });

  loadDesktopChat(win, desktopChatRoute(lastWorkspaceId, lastAssistantId ?? undefined));
}

/**
 * True when the window already shows `route`. A fragment-only `loadFile`
 * navigates within the document, yet Electron rejects it with ERR_FAILED.
 */
function windowShowsRoute(win: AppPage, route: string): boolean {
  try {
    const current = new URL(win.webContents.getURL());
    return current.hash.slice(1) === route || current.pathname + current.search === route;
  } catch {
    return false;
  }
}

/**
 * Resolves true once the window shows `route`. Electron rejects a fragment-only
 * load before the in-page navigation commits, so a rejected reload waits briefly
 * for that navigation before it counts as failed.
 */
function windowLandsOnRoute(win: AppPage, route: string, timeoutMs = 1000): Promise<boolean> {
  if (win.isDestroyed()) return Promise.resolve(false);
  if (windowShowsRoute(win, route)) return Promise.resolve(true);
  const contents = win.webContents;
  return new Promise<boolean>((resolve) => {
    const done = (landed: boolean) => {
      clearTimeout(timer);
      contents.removeListener("did-navigate-in-page", check);
      contents.removeListener("did-navigate", check);
      resolve(landed);
    };
    const check = () => { if (!win.isDestroyed() && windowShowsRoute(win, route)) done(true); };
    const timer = setTimeout(() => done(!win.isDestroyed() && windowShowsRoute(win, route)), timeoutMs);
    contents.on("did-navigate-in-page", check);
    contents.on("did-navigate", check);
  });
}

function isAbortedLoad(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ERR_ABORTED" || /ERR_ABORTED/.test(String(error));
}

/**
 * Load `route` into the Nearby window, then run `after`. A call while a load is
 * in flight only replaces the target route (and queues `after`): the current
 * load is never superseded by the app itself, and once it settles the latest
 * route is loaded if it differs. A load that ends with a newer route pending
 * (including one aborted by a superseding navigation) is not a failure, nor is a
 * rejected reload that landed in place (the window shows the route). Only a
 * failed first load closes the window; a failed reload keeps the current page.
 * Spec: app-desktop.md "Context updates during the Nearby window's load".
 */
function loadDesktopChat(win: BrowserWindow, route: string, after?: () => void): void {
  if (win.isDestroyed()) return;
  if (desktopChatLoad?.win !== win) desktopChatLoad = { win, route, inFlight: false, loaded: false, after: [] };
  const state = desktopChatLoad;
  state.route = route;
  if (after) state.after.push(after);
  if (state.inFlight) return;
  state.inFlight = true;
  const requested = route;
  const settle = (ok: boolean, error?: unknown) => {
    // A rejected reload may still land in place; the load stays in flight
    // (later updates keep deferring) until that is known.
    if (!ok && state.loaded && !win.isDestroyed() && desktopChatLoad === state) {
      void windowLandsOnRoute(win, requested).then((landed) => finish(landed, error));
      return;
    }
    finish(ok, error);
  };
  const finish = (ok: boolean, error?: unknown) => {
    state.inFlight = false;
    if (win.isDestroyed() || desktopChatLoad !== state) return;
    if (ok) state.loaded = true;
    if (state.route !== requested) {
      loadDesktopChat(win, state.route);
      return;
    }
    const follow = state.after.splice(0);
    if (ok) {
      for (const run of follow) run();
      return;
    }
    if (!state.loaded) {
      console.warn("Failed to open the Brian chat window:", error);
      win.close();
      return;
    }
    console.warn(isAbortedLoad(error) ? "Brian chat window reload was interrupted:" : "Brian chat window reload failed:", error);
  };
  void loadApp(win, { route: requested }).then(() => settle(true), (error: unknown) => settle(false, error));
}

function publishCompanionState(state: CompanionState): void {
  if (!brianPetWindow || brianPetWindow.isDestroyed() || brianPetWindow.webContents.isDestroyed()) {
    return;
  }
  brianPetWindow.webContents.send("Use Brian:companion-state", state);
}

function positionDesktopChat(): void {
  if (
    !desktopChatWindow ||
    desktopChatWindow.isDestroyed() ||
    !brianPetWindow ||
    brianPetWindow.isDestroyed()
  ) {
    return;
  }
  const pet = brianPetWindow.getBounds();
  const area = screen.getDisplayMatching(pet).workArea;
  const x = Math.max(area.x, pet.x - DESKTOP_CHAT_WIDTH + 8);
  const y = Math.max(
    area.y,
    Math.min(area.y + area.height - DESKTOP_CHAT_HEIGHT, pet.y + pet.height - DESKTOP_CHAT_HEIGHT),
  );
  desktopChatWindow.setPosition(x, y, false);
}

/**
 * Close a window through `close()`, so the renderer's beforeunload guard for
 * unsaved work (for example a live dock recording) can veto. Resolves true once
 * the window is gone and false on a veto.
 *
 * Electron destroys the window before it emits "closed", and from then on
 * reading `win.webContents` throws "Object has been destroyed". The contents
 * handle is therefore captured while the window is alive, and nothing after
 * `close()` touches the window except `isDestroyed()` and its JS listeners.
 * Spec: app-desktop.md "Account switch and the chat window" (destroyed-window
 * rule).
 */
function closeHonoringUnload(win: BrowserWindow): Promise<boolean> {
  if (win.isDestroyed()) return Promise.resolve(true);
  const contents = win.webContents;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (closed: boolean) => {
      if (settled) return;
      settled = true;
      win.removeListener("closed", onClosed);
      if (!contents.isDestroyed()) contents.removeListener("will-prevent-unload", onVeto);
      resolve(closed);
    };
    const onClosed = () => settle(true);
    const onVeto = () => settle(false);
    win.once("closed", onClosed);
    contents.once("will-prevent-unload", onVeto);
    win.close();
    if (win.isDestroyed()) settle(true);
  });
}

/** Join a simultaneous switch, window close or quit at the same real unload guard. */
const retiringViews = new WeakMap<Electron.WebContents, Promise<boolean>>();
function retireAccountView(page: MainAccountView): Promise<boolean> {
  const contents = page.webContents;
  if (contents.isDestroyed()) return Promise.resolve(true);
  const pending = retiringViews.get(contents);
  if (pending) return pending;
  const retiring = new Promise<boolean>((resolve) => {
    const closed = () => { contents.removeListener("will-prevent-unload", veto); resolve(true); };
    const veto = () => { contents.removeListener("destroyed", closed); resolve(false); };
    contents.once("destroyed", closed);
    contents.once("will-prevent-unload", veto);
    contents.close({ waitForBeforeUnload: true });
  }).finally(() => retiringViews.delete(contents));
  retiringViews.set(contents, retiring);
  return retiring;
}

/**
 * Retire the dedicated chat renderer before a different identity becomes
 * active. It shares the account session, so leaving it open would hand the
 * previous account's transcript, draft binding and late frames to the
 * replacement. Returns false when the chat window vetoes its unload; the caller
 * must then leave the identity unchanged. `messageBrian` refuses to reopen it
 * while the identity is changing. Spec: app-desktop.md "Account switch and the
 * chat window".
 */
async function retireDesktopChatForIdentityChange(transition: ChatWindowIdentityTransition): Promise<boolean> {
  if (chatWindowSurvivesIdentityChange(transition)) return true;
  const win = desktopChatWindow;
  if (!win || win.isDestroyed()) return true;
  if (!(await closeHonoringUnload(win))) return false;
  if (desktopChatWindow === win) desktopChatWindow = null;
  return true;
}

/**
 * The companion's workspace/assistant context and a pending native prompt
 * belong to the identity that produced them. Called at the commit point of a
 * same-deployment identity change, so the replacement main window supplies the
 * next context; a failed switch keeps the current one.
 */
function forgetCompanionContext(): void {
  ++connectorAttempt;
  closeConnectorServer();
  lastWorkspaceId = null;
  lastAssistantId = null;
  pendingUseBrianPrompt = null;
  pendingNearbyUseBrian = false;
}

function revealDesktopChat(): void {
  if (!desktopChatWindow || desktopChatWindow.isDestroyed()) return;
  positionDesktopChat();
  desktopChatWindow.show();
  desktopChatWindow.focus();
}

function positionBrianPet(): void {
  if (!brianPetWindow || brianPetWindow.isDestroyed()) return;
  const fallbackArea = screen.getPrimaryDisplay().workArea;
  const desired =
    brianPetPosition ??
    {
      x: fallbackArea.x + fallbackArea.width - BRIAN_PET_WIDTH - BRIAN_PET_GUTTER,
      y: fallbackArea.y + fallbackArea.height - BRIAN_PET_HEIGHT - BRIAN_PET_GUTTER,
    };
  const area = screen.getDisplayMatching({
    x: desired.x,
    y: desired.y,
    width: BRIAN_PET_WIDTH,
    height: BRIAN_PET_HEIGHT,
  }).workArea;
  brianPetPosition = clampBrianPosition(
    desired,
    area,
    { width: BRIAN_PET_WIDTH, height: BRIAN_PET_HEIGHT },
  );
  brianPetWindow.setPosition(brianPetPosition.x, brianPetPosition.y, false);
  positionDesktopChat();
}

function moveBrianPet(screenX: number, screenY: number): void {
  if (!brianPetWindow || brianPetWindow.isDestroyed() || !brianPetDragOffset) return;
  const display = screen.getDisplayNearestPoint({ x: Math.round(screenX), y: Math.round(screenY) });
  brianPetPosition = clampBrianPosition(
    {
      x: Math.round(screenX - brianPetDragOffset.x),
      y: Math.round(screenY - brianPetDragOffset.y),
    },
    display.workArea,
    { width: BRIAN_PET_WIDTH, height: BRIAN_PET_HEIGHT },
  );
  brianPetWindow.setPosition(brianPetPosition.x, brianPetPosition.y, false);
  positionDesktopChat();
}

function persistBrianPetPosition(): void {
  if (!brianPetPosition) return;
  try {
    writeFileSync(brianPositionFile(), serializeBrianPosition(brianPetPosition));
  } catch (error) {
    console.warn("Failed to persist Brian companion position:", error);
  }
}

function showBrianPet(): void {
  if (brianPetWindow && !brianPetWindow.isDestroyed()) {
    positionBrianPet();
    brianPetWindow.showInactive();
    return;
  }

  const win = new BrowserWindow({
    width: BRIAN_PET_WIDTH,
    height: BRIAN_PET_HEIGHT,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: PET_PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      devTools: false,
      spellcheck: false,
    },
  });
  brianPetWindow = win;
  positionBrianPet();
  win.setAlwaysOnTop(true, "floating");
  // A floating companion must not transform the entire macOS app into a UIElement.
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.once("ready-to-show", () => win.showInactive());
  win.on("closed", () => {
    if (brianPetWindow === win) brianPetWindow = null;
    if (desktopChatWindow && !desktopChatWindow.isDestroyed()) desktopChatWindow.close();
  });
  void win.loadFile(BRIAN_PET_PAGE);
}

function stopAwakeBrianBlocker(): void {
  if (awakeBrianBlockerId === null) return;
  if (powerSaveBlocker.isStarted(awakeBrianBlockerId)) {
    powerSaveBlocker.stop(awakeBrianBlockerId);
  }
  awakeBrianBlockerId = null;
}

function publishBrianNearbyState(): void {
  if (
    mainWindow &&
    !mainWindow.isDestroyed() &&
    !mainWindow.webContents.isDestroyed()
  ) {
    mainWindow.webContents.send("Use Brian:brian-nearby-state", keepBrianAwake);
  }
}

function syncAwakeBrianMode(): void {
  if (keepBrianAwake) {
    if (awakeBrianBlockerId === null || !powerSaveBlocker.isStarted(awakeBrianBlockerId)) {
      awakeBrianBlockerId = powerSaveBlocker.start("prevent-app-suspension");
    }
    showBrianPet();
    publishBrianNearbyState();
    return;
  }

  stopAwakeBrianBlocker();
  if (brianPetWindow && !brianPetWindow.isDestroyed()) brianPetWindow.destroy();
  brianPetWindow = null;
  if (desktopChatWindow && !desktopChatWindow.isDestroyed()) desktopChatWindow.close();
  desktopChatWindow = null;
  publishBrianNearbyState();
}

function useBrianInMainWindow(): void {
  pendingNearbyUseBrian = false;
  const needsWindow = !mainWindow || mainWindow.isDestroyed();
  const win = ensureWindow({ useBrian: true });
  focusWindow(win);
  if (needsWindow) return;
  if (isAppPage(win) && !win.webContents.isLoadingMainFrame()) {
    notifyUseBrian(win);
    return;
  }
  void loadApp(win, { useBrian: true });
}

function toggleKeepBrianAwake(): void {
  const next = !keepBrianAwake;
  try {
    writeFileSync(awakeBrianFile(), serializeAwakeBrianPreference(next));
  } catch (error) {
    console.warn("Failed to persist Keep Brian Nearby preference:", error);
    refreshAppMenu();
    refreshTrayMenu();
    dialog.showErrorBox(
      "Could not update Keep Brian Nearby",
      "Use Brian could not save this setting. Check that its application data folder is writable and try again.",
    );
    return;
  }
  keepBrianAwake = next;
  syncAwakeBrianMode();
  if (
    !keepBrianAwake &&
    pendingNearbyUseBrian &&
    pendingUseBrianPrompt !== null
  ) {
    useBrianInMainWindow();
  }
  refreshAppMenu();
  refreshTrayMenu();
}

// ── Recorder overlay (docs/architecture/media/live-capture.md) ─────────
//
// A small frameless always-on-top window the shell shows while app-web has a
// latched live recording (the renderer signals via the preload bridge's
// `setRecording`). It loads app-web's `/recorder-overlay` page — the shell
// serves NO UI of its own — and that page mirrors the recorder over a
// same-origin BroadcastChannel, so this window needs no preload and no IPC
// beyond its lifetime. Pinned to every workspace/fullscreen Space: the whole
// point is staying visible while the user lives in their notes or browser
// during the call.

const OVERLAY_WIDTH = 340;
const OVERLAY_HEIGHT = 56;
let recorderOverlay: BrowserWindow | null = null;

function showRecorderOverlay(): void {
  if (recorderOverlay && !recorderOverlay.isDestroyed()) return;
  const area = screen.getPrimaryDisplay().workArea;
  const win = new BrowserWindow({
    width: OVERLAY_WIDTH,
    height: OVERLAY_HEIGHT,
    x: area.x + area.width - OVERLAY_WIDTH - 24,
    y: area.y + 24,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      session: targetSession(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  // "floating" keeps it above normal windows without fighting the OS for
  // system-level surfaces; visible on all Spaces incl. fullscreen apps.
  win.setAlwaysOnTop(true, "floating");
  // Preserve the main app's Dock presence and native menu activation.
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  // The same security spine as the main window, minimally: the overlay loads
  // ONE app-origin page and must never become a browsing surface — no child
  // windows, no off-origin navigation.
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => {
    // This recorder-only window never needs document navigation.
    event.preventDefault();
  });
  win.once("ready-to-show", () => win.show());
  win.on("closed", () => {
    if (recorderOverlay === win) recorderOverlay = null;
  });
  if (bundledAvailable()) {
    // BroadcastChannel needs BOTH the same session and origin. Packaged main
    // windows use file://, so a remote overlay cannot receive their updates.
    void win.webContents.loadFile(BUNDLE_INDEX, { hash: "/recorder-overlay" });
  } else {
    void win.webContents.loadURL(`${cfg.appUrl}/recorder-overlay`);
  }
  recorderOverlay = win;
}

function destroyRecorderOverlay(): void {
  if (recorderOverlay && !recorderOverlay.isDestroyed()) recorderOverlay.destroy();
  recorderOverlay = null;
}

function handleNavigation(event: Event, url: string): void {
  // A login page or OAuth hop must never load in-window — cancel it and route
  // per target (§2.3): the cloud target first recovers any durable refresh
  // session and starts PKCE only when none remains; a local target mints the
  // local-owner session via the app-web trigger route instead.
  const login = decideLoginAction(url, { auth: cfg.targetAuth, appOrigin: cfg.appOrigin });
  if (login !== "none") {
    event.preventDefault();
    if (login === "pkce") void recoverCloudSessionOrSignIn(currentTrustedAppUrl(ensureWindow()));
    else void mintLocalSession();
    return;
  }
  // A sub-app refresh bounce (the proxy's redirect on a stale access token, or
  // a client authFetch redirect that raced the keep-alive) can't work in the
  // shell: the primary is an external origin, and the shell's host-only jar is
  // one the primary could never write. Refresh shell-side and resume at `next`.
  const bounceNext = cfg.bundled ? null : parseRefreshBounce(url, cfg.appOrigin);
  if (bounceNext) {
    event.preventDefault();
    void resumeAfterRefresh(bounceNext, { preserveLoadedContent: true });
    return;
  }
  if (classifyNavigation(url, cfg.appOrigin) === "external") {
    event.preventDefault();
    void shell.openExternal(url);
  }
}

/**
 * An off-origin server redirect from a local app may be its deployment gateway.
 * Keep ordinary navigations on the existing policy, but verify a redirect via
 * the protected discovery endpoint before resuming the app in Electron's jar.
 */
function handleRedirect(event: Event, url: string): void {
  // During Cloud -> Local validation cfg still describes the CURRENT cloud
  // target; the prospective local target is not persisted until validation
  // succeeds. Route its server redirects as gateway auth explicitly rather
  // than consulting cfg.target and accidentally starting cloud PKCE.
  if (pendingLocalGatewayUrl && isAllowedGatewayNavigation(url, pendingLocalGatewayUrl)) {
    event.preventDefault();
    // Destination validation owns gateway authentication; do not probe the active jar.
    return;
  }
  const action = decideRedirectAction(url, {
    target: cfg.target,
    auth: cfg.targetAuth,
    appOrigin: cfg.appOrigin,
    appUrl: cfg.appUrl,
  });
  if (action === "gateway") {
    event.preventDefault();
    void recoverAppGatewayRedirect(url);
    return;
  }
  if (action !== "none" && action !== "navigation") {
    handleNavigation(event, url);
    return;
  }
  handleNavigation(event, url);
}

async function recoverAppGatewayRedirect(redirectUrl: string): Promise<void> {
  return targetOperations.run(async () => {
    const first = await probeDesktopConfig(cfg.appUrl);
    if (first.kind === "ready") {
      if (classifyNavigation(redirectUrl, cfg.appOrigin) === "internal") {
        await ensureWindow().webContents.loadURL(redirectUrl);
      } else {
        await shell.openExternal(redirectUrl);
      }
      return;
    }
    if (first.kind !== "authentication-required") {
      showLocalDown(ensureWindow());
      return;
    }
    const result = await probeWithGatewayAuthentication(
      desktopConfigUrl(cfg.appUrl),
      () => probeDesktopConfig(cfg.appUrl),
    );
    if (result.kind === "ready") await loadApp(ensureWindow());
    else showLocalDown(ensureWindow(), result.kind === "cancelled" ? "gateway-auth" : "unreachable");

  });
}

/** Catch a gateway that replaces the app document with a 200/401/403 login page. */
async function detectLoadedGatewayChallenge(win: AppPage): Promise<void> {
  return targetOperations.run(async () => {
    if (win.isDestroyed()) return;
    try {
      if (new URL(win.webContents.getURL()).origin !== cfg.appOrigin) return;
    } catch {
      return;
    }
    const first = await probeDesktopConfig(cfg.appUrl);
    if (first.kind !== "authentication-required") return;
    const result = await probeWithGatewayAuthentication(
      desktopConfigUrl(cfg.appUrl),
      () => probeDesktopConfig(cfg.appUrl),
    );
    if (result.kind === "ready") await loadApp(win);
    else showLocalDown(win, result.kind === "cancelled" ? "gateway-auth" : "unreachable");

  });
}

/** Re-authenticate after an API/SSE request is redirected when a gateway cookie expires. */
async function recoverBackgroundGatewayRequest(requestUrl: string): Promise<void> {
  return targetOperations.run(async () => {
    let requestOrigin: string;
    try {
      requestOrigin = new URL(requestUrl).origin;
    } catch {
      return;
    }

    if (requestOrigin === cfg.appOrigin) {
      await probeWithGatewayAuthentication(
        desktopConfigUrl(cfg.appUrl),
        () => probeDesktopConfig(cfg.appUrl),
      );
      return;
    }

    if (requestOrigin === new URL(cfg.apiUrl).origin) {
      await probeWithGatewayAuthentication(healthUrl(cfg.apiUrl), () => probeLocalBrain(cfg.apiUrl));
    }

  });
}

/** Show the main app account view (never a blank window). */
function promptSignIn(): void {
  if (mainWindow && !mainWindow.isDestroyed() && isAppPage(mainWindow) && sessionGuardRenderers.has(mainWindow.webContents.id)) {
    stopRetryWatchers();
    notifyNativeSessionCleared("expired");
    focusWindow(mainWindow);
    return;
  }
  stopRetryWatchers(); // leaving the offline/brain-down state for a real sign-out
  // Defer past Chromium's intercepted redirect cancellation so it cannot
  // abort the replacement app load.
  setImmediate(() => {
    const win = ensureWindow();
    void loadApp(win, { accountEntry: "signed-out" }).then(
      () => focusWindow(win),
      (err) => ignoreAbortedLoad("Account entry", err),
    );
  });
}

// ── Offline landing + auto-retry ───────────────────────────────
//
// A signed-in user whose Mac drops off the network must never be bounced to the
// main app account view (that reads as a spurious logout). Instead the shell shows a
// branded offline landing and polls connectivity, reloading the app the moment
// the network returns. The jar's refresh token is untouched throughout. Spec:
// docs/architecture/features/app-desktop.md → "Offline resilience".

const OFFLINE_RETRY_INTERVAL_MS = 5 * 1000;
let offlineRetryTimer: ReturnType<typeof setInterval> | null = null;
/** The local-brain reconnect watcher (§2.2) — mutually exclusive with the offline one. */
let localRetryTimer: ReturnType<typeof setInterval> | null = null;

/** Stop both reconnect watchers (offline + local-brain). */
function stopRetryWatchers(): void {
  if (offlineRetryTimer) {
    clearInterval(offlineRetryTimer);
    offlineRetryTimer = null;
  }
  if (localRetryTimer) {
    clearInterval(localRetryTimer);
    localRetryTimer = null;
  }
}

/**
 * Reload the app once connectivity is back. Clears the watcher first so a slow
 * load can't stack reloads; if the load fails again, `did-fail-load` re-arms the
 * watcher via `showOffline`. `net.isOnline()` only proves *some* network exists,
 * not that our origin is reachable — that's fine, a still-failing load just
 * re-shows the offline landing.
 */
async function retryLoad(win: AppPage): Promise<void> {
  return targetOperations.run(async () => {
    stopRetryWatchers();
    await loadApp(win);

  });
}

/**
 * Show the offline landing and start polling for the network to return. Keeps
 * the session intact — only a real sign-out (`promptSignIn`) clears the user.
 */
function showOffline(win: AppPage): void {
  void win.webContents.loadFile(OFFLINE_PAGE).then(() => focusWindow(win));
  stopRetryWatchers();
  offlineRetryTimer = setInterval(() => {
    if (net.isOnline()) void retryLoad(win);
  }, OFFLINE_RETRY_INTERVAL_MS);
}

// ── Local target (§2.2/§2.3, docs/plans/consumer-local-experience.md) ─
//
// The machinery for fronting a local / self-hosted brain: the paired-API
// health probe, the local-owner session mint (a local brain has no login),
// the brain-not-reachable landing + auto-reconnect, and account switching
// target switch. Every decision is pure (target-store.ts / window-policy.ts);
// only the IO lives here.

type LocalProbeResult<T> =
  | { kind: "ready"; value: T }
  | { kind: "authentication-required" }
  | { kind: "unreachable" }
  | { kind: "cancelled" };

/** Probe `/health`, requiring the API's JSON contract rather than any HTTP 2xx. */
async function probeLocalBrain(apiUrl: string, fetchImpl = gatewayProbeFetch): Promise<LocalProbeResult<undefined>> {
  const result = await probeExpectedJson(healthUrl(apiUrl), { fetchImpl });
  if (result.kind === "authentication-required") return result;
  if (result.kind === "ok" && isHealthyDocument(result.body)) {
    return { kind: "ready", value: undefined };
  }
  return { kind: "unreachable" };
}

/**
 * Ask the deployment where its own API lives (`GET /api/desktop-config`).
 * Returns the declared base, or `null` for the caller to derive instead.
 *
 * This is what lets a reverse-proxied self-host be reached at all: hostname
 * derivation only covers `localhost`, an `api.` sibling, and same-host `:4000`,
 * so a brain served at e.g. `https://brian.example.com` with its API on 443
 * under a different name was previously unreachable. Never throws — an older
 * self-host 404s here and falls back.
 */
async function probeDesktopConfig(
  appUrl: string,
  fetchImpl = gatewayProbeFetch,
): Promise<LocalProbeResult<DeclaredDesktopConfig | null>> {
  const result = await probeExpectedJson(desktopConfigUrl(appUrl), {
    allowNotFound: true,
    fetchImpl,
  });
  if (result.kind === "authentication-required") return result;
  if (result.kind === "missing") return { kind: "ready", value: null };
  if (result.kind === "ok") {
    return { kind: "ready", value: parseDesktopConfig(result.body) };
  }
  return { kind: "unreachable" };
}

/**
 * Refresh rollout capabilities for the fixed cloud target before a bundled
 * renderer copies links. The cloud API URL is intentionally rejected by the
 * self-host declaration parser, so this reads only browser-safe public
 * metadata and keeps the compiled target pairing authoritative.
 */
async function refreshCloudPublicConfig(): Promise<void> {
  if (cfg.target !== "cloud") return
  try {
    const response = await net.fetch(desktopConfigUrl(cfg.appUrl), {
      signal: AbortSignal.timeout(3500),
      cache: "no-store",
      redirect: "manual",
      headers: { Accept: "application/json" },
    })
    if (!response.ok) return
    const declared = parseDesktopPublicConfig(await response.json())
    if (!declared) return
    const {
      pageLinkHandoffVersion: _oldHandoff,
      internalLinkAliasesVersion: _oldAliases,
      ...current
    } = cfg.publicConfig
    cfg = Object.freeze({
      ...cfg,
      publicConfig: {
        ...current,
        ...(declared.pageLinkHandoffVersion === 1 ? { pageLinkHandoffVersion: 1 as const } : {}),
        ...(declared.internalLinkAliasesVersion === 1 ? { internalLinkAliasesVersion: 1 as const } : {}),
      },
    })
  } catch {
    // Missing/old/unreachable web means no handoff capability is advertised.
  }
}

type DesktopConfigResult =
  | { readonly kind: "configured"; readonly config: DeclaredDesktopConfig | null }
  | { readonly kind: "managed-oauth"; readonly resourceMetadataUrl: string }
  | { readonly kind: "legacy-access" };

async function fetchDeclaredApiUrl(
  appUrl: string,
  grant: CloudflareAccessGrant | null = null,
): Promise<DesktopConfigResult> {
  try {
    const requestUrl = desktopConfigUrl(appUrl);
    const authorization = accessAuthorizationForUrl(grant, requestUrl);
    const res = await net.fetch(desktopConfigUrl(appUrl), {
      signal: AbortSignal.timeout(3500),
      cache: "no-store",
      redirect: "manual",
      headers: {
        Accept: "application/json",
        ...(authorization ? { Authorization: authorization } : {}),
      },
    });
    if (res.ok) return { kind: "configured", config: parseDesktopConfig(await res.json()) };
    const access = classifyDesktopConfigAccessResponse({
      status: res.status,
      wwwAuthenticate: res.headers.get("www-authenticate"),
      location: res.headers.get("location"),
      appUrl,
    });
    if (access.kind !== "none") return access;
    // 404 — a self-host predating the endpoint. Preserve the historical
    // hostname-derivation fallback for every non-Access response.
    return { kind: "configured", config: null };
  } catch {
    return { kind: "configured", config: null };
  }
}

/** Authenticate once when a probe reports a gateway challenge, then re-probe. */
async function probeWithGatewayAuthentication<T>(
  protectedUrl: string,
  probe: () => Promise<LocalProbeResult<T>>,
  context = gatewayContext(),
): Promise<LocalProbeResult<T>> {
  const first = await probe();
  if (first.kind !== "authentication-required") return first;

  const authenticated = await authenticateGateway(protectedUrl, async () => {
    const result = await probe();
    return result.kind === "ready";
  }, context);
  if (!authenticated) return { kind: "cancelled" };
  return probe();
}

/**
 * Electron's session.fetch may follow a Cloudflare Access redirect despite a
 * manual redirect request, yielding an opaque failed probe instead of the 302.
 * For an explicitly chosen HTTPS self-host, fall back to opening the protected
 * endpoint itself: Chromium follows the Access chain visibly, while the same
 * JSON probe remains the only completion signal.
 */
async function probeWithVisibleGatewayFallback<T>(
  protectedUrl: string,
  probe: () => Promise<LocalProbeResult<T>>,
  interactiveUrl = protectedUrl,
  context = gatewayContext(),
): Promise<LocalProbeResult<T>> {
  const first = await probe();
  if (first.kind === "ready") return first;
  if (first.kind !== "authentication-required" && new URL(protectedUrl).protocol !== "https:") {
    return first;
  }
  const authenticated = await authenticateGateway(interactiveUrl, async () => {
    const result = await probe();
    return result.kind === "ready";
  }, context);
  if (!authenticated) return { kind: "cancelled" };
  return probe();
}

/** Validate both protected origins before loading or adopting a local target. */
async function validateLocalTarget(
  initial: AccountTarget,
  grant: CloudflareAccessGrant | null = activeAccessGrant,
): Promise<LocalProbeResult<{
  apiUrl: string
  declaredApiUrl: string | null
  auth: TargetAuth
  publicConfig: DesktopPublicConfig | null
}>> {
  return targetOperations.run(async () => {
    let declaredApiUrl: string | null = null;
    const result = await validateGatewayTarget(initial,
      (target) => gatewayContext(target, grant),
      async (target, context) => {
        console.log(`[gateway-auth] validating app ${target.appUrl} api=${target.apiUrl}`);
        const config = await probeWithVisibleGatewayFallback(
          desktopConfigUrl(target.appUrl),
          () => probeDesktopConfig(target.appUrl, context.fetch),
          desktopConfigUrl(target.appUrl), context,
        );
        if (config.kind !== "ready") return config;
        declaredApiUrl = config.value?.apiUrl ?? null;
        return { kind: "ready", value: {
          ...target,
          apiUrl: config.value?.apiUrl ?? target.apiUrl,
          auth: config.value?.auth ?? target.auth,
          publicConfig: config.value?.publicConfig ?? target.publicConfig,
        } };
      },
      (target, context) => probeWithVisibleGatewayFallback(
        healthUrl(target.apiUrl), () => probeLocalBrain(target.apiUrl, context.fetch),
        healthUrl(target.apiUrl), context,
      ),
    );
    if (result.kind !== "ready") {
      console.warn(`[gateway-auth] target validation ended: ${result.kind}`);
      return result;
    }
    console.log(`[gateway-auth] target ready: app=${result.value.appUrl} api=${result.value.apiUrl}`);
    return { kind: "ready", value: {
      apiUrl: result.value.apiUrl, declaredApiUrl,
      auth: result.value.auth, publicConfig: result.value.publicConfig ?? null,
    } };
  });
}

/** Replace the account view after old-target operations have settled. */
async function activateTarget(
  kind: TargetKind,
  appUrl?: string,
  apiUrl?: string | null,
  auth?: TargetAuth,
  installSession?: () => Promise<void>,
  publicConfig?: DesktopPublicConfig | null,
  initialRoute?: string,
  linkRequestId?: string,
): Promise<boolean> {
  if (cfg.envTargetOverride || changingTarget || recorderOverlay) return false;
  changingTarget = true;
  embeddedBrowser.dispose();
  const oldWindow = mainWindow;
  const host = oldWindow?.host;
  try {
    cancelSignIn();
    closeConnectorServer();
    if (!(await targetOperations.idle())) return false;
    // Both renderers can veto unload. Retire Nearby before changing its identity.
    if (!(await retireDesktopChatForIdentityChange({ kind: "deployment-switch" }))) return false;
    if (oldWindow && !(await retireAccountView(oldWindow))) return false;
    // Closing may flush work. It must finish against the original config.
    if (!(await targetOperations.idle()) || host?.isDestroyed()) return false;
    const raw = serializePersistedTarget(kind, appUrl, apiUrl, auth, publicConfig);
    const next = resolveConfig(process.env, raw, bundledDefaultForRuntime(app.isPackaged));
    writeFileSync(targetFile(), raw);
    stopRetryWatchers();
    cancelSignIn();
    closeConnectorServer();
    lastWorkspaceId = null;
    lastAssistantId = null;
    lastLocalMintAt = 0;
    requestedCaptureSourceId = null;
    capturePreparations.clear();
    pendingUseBrianPrompt = null;
    pendingNearbyUseBrian = false;
    accessReauthorizationNeeded = false;
    cfg = next;
    installSessionPolicies();
    if (installSession) await installSession();
    installAccessRequestHook();
    await prepareAccessForStartup();
    await refreshCloudPublicConfig();
    if (host?.isDestroyed()) return false;
    mainWindow = createWindow(initialRoute ? { route: initialRoute, linkRequestId } : {}, host);
    refreshAppMenu();
    refreshTrayMenu();
    focusWindow(mainWindow);
    return true;
  } catch (err) {
    console.warn("Account deployment switch failed:", err);
    return false;
  } finally {
    changingTarget = false;
    if (oldWindow && mainWindow === oldWindow && !oldWindow.host.isDestroyed() && oldWindow.webContents.isDestroyed()) {
      mainWindow = createWindow({}, oldWindow.host);
    }
    if (pendingUrl) {
      const url = pendingUrl;
      pendingUrl = null;
      handleIncomingUrl(url);
    }
  }
}

function useCloud(installSession?: () => Promise<void>): Promise<boolean> {
  if (selectingAccount || connectingDeployment || removingAccount) return Promise.resolve(false);
  return activateTarget("cloud", rememberedLocalAppUrl(), rememberedLocalApiUrl(), rememberedLocalAuth(), installSession, rememberedLocalPublicConfig());
}

/** The last local address ever used (remembered across a switch to cloud). */
function rememberedLocalAppUrl(): string {
  return parsePersistedTarget(readPersistedTargetRaw())?.appUrl ?? DEFAULT_LOCAL_APP_URL;
}

function rememberedLocalPublicConfig(): DesktopPublicConfig | null {
  return parsePersistedTarget(readPersistedTargetRaw())?.publicConfig ?? null;
}

/**
 * The last API base that local address DECLARED, kept alongside it across a
 * switch to cloud — otherwise the trip back would silently fall to hostname
 * derivation and strand a reverse-proxied self-host on an unreachable `:4000`.
 */
function rememberedLocalApiUrl(): string | null {
  return parsePersistedTarget(readPersistedTargetRaw())?.apiUrl ?? null;
}

function rememberedLocalAuth(): TargetAuth {
  return parsePersistedTarget(readPersistedTargetRaw())?.auth ?? "local-session";
}

let lastLocalMintAt: number | null = null;
let bundledLocalMintInFlight: Promise<boolean> | null = null;

/** Establish the local-owner bearer before a file renderer can make API calls. */
function ensureBundledLocalSession(win: AppPage): Promise<boolean> {
  return targetOperations.run(async () => {
    if (
      !shouldMintLocalSessionBeforeLoad({
        bundled: cfg.bundled,
        targetAuth: cfg.targetAuth,
        hasStoredTokens: readStoredTokens() !== null,
      })
    ) {
      return Promise.resolve(true);
    }
    if (bundledLocalMintInFlight) return bundledLocalMintInFlight;

    const run = (async (): Promise<boolean> => {
      const now = Date.now();
      if (!shouldAttemptLocalMint(lastLocalMintAt, now)) {
        showLocalDown(win, "auth");
        return false;
      }
      lastLocalMintAt = now;
      try {
        const target = await validateLocalTarget(accountTarget());
        if (target.kind !== "ready") {
          showLocalDown(win, target.kind === "cancelled" ? "gateway-auth" : "unreachable");
          return false;
        }
        const result = await exchangeLocalSession(accountTarget());
        if (!result) throw new Error("Local desktop session did not return tokens");
        if (!persistSession(result)) {
          clearStoredTokens();
          showLocalDown(win, "auth");
          return false;
        }
        return true;
      } catch (err) {
        console.warn("Local session mint failed:", err);
        showLocalDown(
          win,
          err instanceof Error && /HTTP (?:400|401|403)/.test(err.message)
            ? "auth"
            : "unreachable",
        );
        return false;
      }
    })();
    bundledLocalMintInFlight = run;
    void run.finally(() => {
      if (bundledLocalMintInFlight === run) bundledLocalMintInFlight = null;
    });
    return run;

  });
}

/**
 * Mint the OSS local-owner session. Bundled mode calls the selected API and
 * persists its token pair; thin compatibility mode loads app-web's same-origin
 * cookie trigger. Cooldown-guarded: an edition/gate mismatch that keeps
 * returning to login cannot loop indefinitely.
 */
async function mintLocalSession(win: AppPage = ensureWindow()): Promise<void> {
  return targetOperations.run(async () => {
    if (cfg.bundled) {
      if (await ensureBundledLocalSession(win)) {
        await loadApp(win);
        focusWindow(win);
      }
      return;
    }
    const now = Date.now();
    if (!shouldAttemptLocalMint(lastLocalMintAt, now)) {
      showLocalDown(win, "auth");
      return;
    }
    lastLocalMintAt = now;
    try {
      await win.webContents.loadURL(localMintUrl(cfg.appUrl));
    } catch (err) {
      console.warn("Local session mint failed:", err);
      showLocalDown(
        win,
        err instanceof Error && /HTTP (?:400|401|403)/.test(err.message)
          ? "auth"
          : "unreachable",
      );
    }

  });
}

/**
 * Show the brain-not-reachable landing (§2.2) and start the reconnect
 * watcher. Unlike the cloud offline watcher, `net.isOnline()` says nothing
 * about a localhost brain — so this one re-probes the paired API and reloads
 * the app the moment `/health` answers.
 */
function showLocalDown(
  win: AppPage,
  reason: "unreachable" | "auth" | "gateway-auth" = "unreachable",
): void {
  void loadApp(win, { accountEntry: reason })
    .then(() => focusWindow(win));
  stopRetryWatchers();
  if (reason !== "unreachable") return;
  localRetryTimer = setInterval(() => {
    void (async () => {
      if ((await probeLocalBrain(cfg.apiUrl)).kind === "ready") await retryLoad(win);
    })();
  }, OFFLINE_RETRY_INTERVAL_MS);
}

/**
 * The menu/tray "Switch to ..." action. Cloud → local ALWAYS opens the
 * in-app Add account dialog when its renderer is ready; otherwise it loads
 * the shared renderer and queues the same dialog request. In either view:
 * the user confirms or edits the URL, and Connect probes + switches. Never
 * silently adopt whatever answers on the default port — a dev running the
 * hosted-edition stack there gets the wrong brain with familiar data, which
 * reads as a bug. Local → cloud always switches (the local address stays
 * remembered for the way back).
 */
function chooseOwnDeployment(): void {
  if (changingTarget || selectingAccount || connectingDeployment || removingAccount) return;
  const win = ensureWindow();
  if (isAppPage(win) && accountDialogRenderers.has(win.webContents.id)) {
    win.webContents.send("Use Brian:choose-deployment", rememberedLocalAppUrl());
    focusWindow(win);
    return;
  }
  void loadApp(win, { accountEntry: "signed-out" }).then(() => {
    win.webContents.send("Use Brian:choose-deployment", rememberedLocalAppUrl());
    focusWindow(win);
  });
}

function switchTargetFromMenu(): void {
  if (cfg.target === "local") void useCloud();
  else chooseOwnDeployment();
}

function isCurrentAccountSender(id: number): boolean {
  return [mainWindow, desktopChatWindow].some((win) =>
    win && !win.isDestroyed() && win.webContents.id === id &&
    (isAppPage(win) || ["", "about:blank"].includes(win.webContents.getURL())));
}

function isTrustedLinkSender(event: IpcMainInvokeEvent): boolean {
  const win = mainWindow;
  return Boolean(
    win &&
    !win.isDestroyed() &&
    event.sender.id === win.webContents.id &&
    event.senderFrame === event.sender.mainFrame &&
    (isAppPage(win) || isLinkRecoveryPage(win)),
  );
}

/** Return the live window, recreating it if it was closed (tray app model). */
function ensureWindow(initialLoad: { useBrian?: boolean; route?: string; linkRequestId?: string } = {}): MainAccountView {
  if (!mainWindow || mainWindow.host.isDestroyed()) {
    mainWindow = createWindow(initialLoad);
  }
  return mainWindow;
}

function focusWindow(win: AppPage): void {
  const host = nativeWindow(win);
  if (host.isDestroyed()) return;
  if (host.isMinimized()) host.restore();
  // Sign-in completes in the *system browser* (the loopback/`usebrian://`
  // callback), so when we get here that browser is the frontmost macOS app and
  // we are a background process. `win.focus()` alone can't make our window key
  // from the background — macOS blocks focus stealing — so the window surfaces
  // but its web view never becomes first responder and the page silently
  // refuses clicks. `app.focus({ steal: true })` activates the whole app first;
  // only then does `webContents.focus()` actually stick.
  if (process.platform === "darwin") app.focus({ steal: true });
  host.show();
  host.focus();
  // Give the web contents keyboard/mouse focus too — a `BrowserWindow` can be
  // the key window (active traffic lights) while its `webContents` never took
  // input focus after a load, which reads as "the page won't accept clicks".
  if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.focus();
}

/** True when a packaged client bundle is present and bundled mode is on. */
function bundledAvailable(): boolean {
  return cfg.bundled && existsSync(BUNDLE_INDEX);
}

/**
 * Load the app into the window. In bundled mode with a present bundle, load the
 * SPA from disk (`loadFile`, offline-capable); otherwise load the live canvas
 * origin (`loadURL`) exactly as the thin shell always has. `capture` routes to
 * the quick-capture surface. Until a bundle is packaged, `bundledAvailable()`
 * is false and this is byte-for-byte the prior `loadURL` behavior.
 */
async function loadApp(
  win: AppPage,
  opts: {
    capture?: boolean;
    record?: boolean;
    route?: string;
    useBrian?: boolean;
    linkRequestId?: string;
    accountEntry?: "signed-out" | "unreachable" | "auth" | "gateway-auth" | "access";
  } = {},
): Promise<void> {
  return targetOperations.run(async () => {
    if (win.isDestroyed()) return;
    const hasUseBrianPrompt =
      opts.useBrian === true || pendingUseBrianPrompt !== null;
    if (opts.accountEntry || bundledAvailable()) {
      if (!existsSync(BUNDLE_INDEX)) {
        dialog.showErrorBox("Account view unavailable", "Build the desktop renderer before opening account controls.");
        nativeWindow(win).show();
        return;
      }
      if (!opts.accountEntry && !(await ensureBundledLocalSession(win))) return;
      // The bundled renderer loads from file://, so it has no env: hand it the API
      // base (and the capture/record intent) via the query string. The client reads
      // `?api=` for Bearer requests and `?app=` for shareable web page links.
      const query: Record<string, string> = {
        app: cfg.appUrl,
        api: cfg.apiUrl,
        publicConfig: JSON.stringify(cfg.publicConfig),
      };
      if (opts.accountEntry) query.accountEntry = opts.accountEntry;
      if (opts.capture) query.capture = "1";
      if (opts.record) query.record = "1";
      if (hasUseBrianPrompt) query.useBrian = "1";
      await win.webContents.loadFile(BUNDLE_INDEX, {
        query,
        ...(opts.route ? { hash: opts.route } : {}),
      });
      if (opts.linkRequestId && !win.webContents.isDestroyed()) {
        win.webContents.send("Use Brian:link-navigation-delivery", opts.linkRequestId);
      }
      return;
    }
    if (cfg.target === "local") {
      const target = await validateLocalTarget(accountTarget());
      if (target.kind !== "ready") {
        showLocalDown(win, target.kind === "cancelled" ? "gateway-auth" : "unreachable");
        return;
      }
    }
    const targetUrl = new URL(opts.route ?? cfg.appUrl, cfg.appUrl);
    if (opts.capture) targetUrl.searchParams.set("capture", "1");
    else if (opts.record) targetUrl.searchParams.set("record", "1");
    else if (!opts.route && hasUseBrianPrompt)
      targetUrl.searchParams.set("useBrian", "1");
    await win.webContents.loadURL(targetUrl.toString());
    if (opts.linkRequestId && !win.webContents.isDestroyed()) {
      win.webContents.send("Use Brian:link-navigation-delivery", opts.linkRequestId);
    }

  });
}

function summonAndCapture(): void {
  if (changingTarget) return;
  const win = ensureWindow();
  focusWindow(win);
  void loadApp(win, { capture: true });
}

/**
 * The record entry (tray / app menu / global hotkey / `usebrian://record`):
 * summon the window and load with `?record=1` so app-web's dock recorder
 * auto-starts a latched capture (docs/architecture/media/live-capture.md).
 * On macOS the OS-level mic consent is requested FIRST — under the hardened
 * runtime `getUserMedia` fails silently without it, and asking at the moment
 * of record intent is exactly when the user expects the prompt.
 */
function summonAndRecord(): void {
  if (changingTarget) return;
  if (process.platform === "darwin") {
    void systemPreferences.askForMediaAccess("microphone").catch(() => {});
  }
  const win = ensureWindow();
  focusWindow(win);
  void loadApp(win, { record: true });
}

// ── Sign-in (RFC 8252 + PKCE) ──────────────────────────────────

/**
 * The PKCE verifier is persisted here as well as held in memory: on macOS the
 * `usebrian://auth` callback often arrives in a freshly-launched process (cold
 * start / relaunch), which has no in-memory verifier. Persisting it lets
 * whichever process handles the callback complete the exchange.
 */
function pendingVerifierFile(): string {
  return join(app.getPath("userData"), "pending-signin.json");
}

function readPersistedVerifier(): ReturnType<typeof parsePendingVerifier> {
  try {
    return parsePendingVerifier(readFileSync(pendingVerifierFile(), "utf8"), Date.now());
  } catch {
    return null;
  }
}

function clearPersistedVerifier(): void {
  try {
    rmSync(pendingVerifierFile(), { force: true });
  } catch {
    /* best-effort */
  }
}

// ── Bundled-mode token store (Bearer auth) ─────────────────────
//
// In bundled mode the renderer's origin isn't `app.usebrian.ai`, so cookies
// don't apply — it authenticates with a Bearer token the shell holds, encrypted
// via the OS keychain (`safeStorage`) in `tokens.bin`. The preload bridge seeds
// the renderer from `get-tokens` and persists rotations via `set-tokens`. The
// pure serialize/validate/crypto logic lives in `desktop-token-store.ts` (tested);
// only the keychain + file I/O is here. All of this is inert unless `cfg.bundled`.

/** safeStorage-backed cipher; `isAvailable` gates persistence (no plaintext on disk). */
const tokenCipher: TokenCipher = {
  isAvailable: () => safeStorage.isEncryptionAvailable(),
  encryptString: (plain) => safeStorage.encryptString(plain),
  decryptString: (buf) => safeStorage.decryptString(buf),
};

function tokensFile(): string {
  return join(app.getPath("userData"), "tokens.bin");
}
const deploymentAccounts = new DeploymentAccounts(
  tokenCipher,
  () => readFileSync(join(app.getPath("userData"), "deployment-accounts.bin")),
  (blob) => {
    const file = join(app.getPath("userData"), "deployment-accounts.bin");
    writeFileSync(`${file}.tmp`, blob, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  },
);

function pendingLinkFile(): string {
  return join(app.getPath("userData"), "pending-link-navigation.bin");
}

function persistPendingLink(record: PendingLinkNavigation | null): void {
  try {
    if (!record) {
      rmSync(pendingLinkFile(), { force: true });
      return;
    }
    const blob = encryptBlob(tokenCipher, serializePendingLinkNavigation(record));
    if (!blob) return;
    const file = pendingLinkFile();
    writeFileSync(`${file}.tmp`, blob, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  } catch (error) {
    console.warn("Failed to persist pending link navigation:", error);
  }
}

function readPendingLink(): PendingLinkNavigation | null {
  if (!tokenCipher.isAvailable()) return null;
  try {
    return parsePendingLinkNavigation(
      tokenCipher.decryptString(readFileSync(pendingLinkFile())),
      Date.now(),
    );
  } catch {
    return null;
  }
}

function isLinkRecoveryPage(win: AppPage): boolean {
  try {
    return new URL(win.webContents.getURL()).pathname === pathToFileURL(LINK_RECOVERY_PAGE).pathname;
  } catch {
    return false;
  }
}

function publishLinkNavigation(state: LinkNavigationDisplayState | null): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (isAppPage(mainWindow) || isLinkRecoveryPage(mainWindow)) {
    mainWindow.webContents.send("Use Brian:link-navigation-state", state);
    focusWindow(mainWindow);
    return;
  }
  if (state && existsSync(LINK_RECOVERY_PAGE)) {
    void mainWindow.webContents.loadFile(LINK_RECOVERY_PAGE).then(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("Use Brian:link-navigation-state", state);
        focusWindow(mainWindow);
      }
    });
  }
}

const linkNavigation = new LinkNavigationCoordinator({
  accounts: () => deploymentAccounts.snapshot(),
  async refreshAccount(accountKey) {
    const saved = deploymentAccounts.find(accountKey);
    if (!saved) return { kind: "reauthenticate" };
    let refreshed: DesktopSession | null;
    try {
      refreshed = await refreshSessionForTarget(saved.target, saved.tokens.refreshToken, true);
    } catch {
      return { kind: "unreachable" };
    }
    if (!refreshed) {
      deploymentAccounts.remove(accountKey);
      return { kind: "reauthenticate" };
    }
    const tokens = parseStoredTokens(serializeTokens(refreshed, Date.now()));
    if (!tokens) return { kind: "unreachable" };
    // Persist rotation independently from eventual navigation activation.
    const updated = deploymentAccounts.rotate(saved.target, saved.tokens, tokens, false);
    if (!updated) return { kind: "unreachable" };
    return { kind: "ok", accessToken: updated.accessToken, accountKey: deploymentAccountKey({ target: saved.target, tokens: updated }) };
  },
  async authorize(accountKey, accessToken, destination) {
    const saved = deploymentAccounts.find(accountKey);
    if (!saved) return { kind: "reauthenticate" };
    return authorizeDeploymentDestination({
      destination,
      target: saved.target,
      accessToken,
      fetch: (input, init) => targetSession(saved.target).fetch(input, init),
    });
  },
  async deliver(accountKey, route, requestId) {
    const saved = deploymentAccounts.find(accountKey);
    if (!saved) return "unreachable";
    const currentTokens = deploymentAccounts.current(accountTarget());
    const currentKey = currentTokens
      ? deploymentAccountKey({ target: accountTarget(), tokens: currentTokens })
      : null;
    if (deploymentKey(saved.target) === deploymentKey(accountTarget()) && currentKey === accountKey) {
      const win = ensureWindow();
      focusWindow(win);
      try {
        await loadApp(win, { route, linkRequestId: requestId });
        return "delivered";
      } catch {
        return "unreachable";
      }
    }
    const selected = await selectDeploymentAccount(accountKey, route, requestId);
    return selected.ok ? "delivered" : "blocked";
  },
  persist: persistPendingLink,
  publish: publishLinkNavigation,
  openBrowser: (url) => { void shell.openExternal(url); },
});

/** Copy the legacy shared jar once into its known startup/cloud deployments. */
async function migrateLegacyCookies(target: AccountTarget): Promise<void> {
  const key = createHash("sha256").update(deploymentKey(target)).digest("hex");
  const marker = join(app.getPath("userData"), `cookies-migrated-${key}`);
  if (existsSync(marker)) return;
  try {
    for (const url of new Set([target.appUrl, target.apiUrl])) {
      for (const cookie of await session.defaultSession.cookies.get({ url })) {
        await targetSession(target).cookies.set({
          url, name: cookie.name, value: cookie.value,
          ...(cookie.hostOnly ? {} : { domain: cookie.domain }),
          path: cookie.path, secure: cookie.secure, httpOnly: cookie.httpOnly,
          sameSite: cookie.sameSite,
          ...(cookie.session ? {} : { expirationDate: cookie.expirationDate }),
        });
      }
    }
    writeFileSync(marker, "1", { mode: 0o600 });
  } catch { console.warn("Could not migrate the legacy desktop cookie session."); }
}

/** Legacy tokens belong only to the target selected when this process started. */
function migrateLegacyTokens(): void {
  try {
    const tokens = decryptTokens(tokenCipher, readFileSync(tokensFile()));
    if (tokens && (deploymentAccounts.current(accountTarget()) || deploymentAccounts.put(accountTarget(), tokens))) {
      rmSync(tokensFile(), { force: true });
    }
  } catch { /* No legacy session. */ }
}

function readStoredTokens(): StoredTokens | null {
  return deploymentAccounts.current(accountTarget());
}

function persistSession(sess: DesktopSession, refreshedFrom?: StoredTokens): boolean {
  const tokens = parseStoredTokens(serializeTokens(sess, Date.now()));
  if (!tokens) return false;
  const previousId = readStoredTokens()?.user?.id;
  const saved = refreshedFrom ? deploymentAccounts.rotate(accountTarget(), refreshedFrom, tokens) : deploymentAccounts.put(accountTarget(), tokens);
  if (saved && readStoredTokens()?.user?.id !== previousId) embeddedBrowser.dispose();
  return Boolean(saved);
}

function persistRendererTokens(input: unknown): void {
  if (!readStoredTokens()) return; // A late renderer refresh cannot undo logout.
  const serialized = serializeRendererTokens(input, Date.now());
  const tokens = serialized ? parseStoredTokens(serialized) : null;
  if (!tokens) return;
  tokens.user ??= readStoredTokens()?.user;
  if (tokens.user?.id !== readStoredTokens()?.user?.id) embeddedBrowser.dispose();
  deploymentAccounts.put(accountTarget(), tokens);
}

function notifyNativeSessionCleared(reason: "logout" | "expired"): void {
  for (const win of [mainWindow, desktopChatWindow]) if (win && !win.isDestroyed() && isAppPage(win)) {
    win.webContents.send("Use Brian:session-cleared", reason);
  }
}
function clearStoredTokens(reason: "logout" | "expired" = "expired"): void {
  ++credentialGeneration;
  embeddedBrowser.dispose();
  const tokens = readStoredTokens();
  if (tokens) deploymentAccounts.remove(deploymentAccountKey({ target: accountTarget(), tokens }));
  notifyNativeSessionCleared(reason);
}

/** Cookie compatibility mode imports its saved identities without exposing credentials. */
async function listDeploymentAccounts() {
  return targetOperations.run(async () => {
    if (!cfg.bundled) {
      const target = accountTarget();
      const store = await readAccountStoreFromJar();
      const listed: Array<{ tokens: StoredTokens; activate: boolean }> = [];
      for (const account of await readAccountDirFromJar()) {
        const refreshToken = store[account.id];
        if (!refreshToken) continue;
        listed.push({
          tokens: { accessToken: "refresh-required", refreshToken, accessTokenExpiresAt: 0, user: account },
          activate: false,
        });
      }
      const user = parseUserCookieValue(await readJarCookie("user"));
      const accessToken = await readJarCookie("access_token");
      const refreshToken = await readJarCookie("refresh_token");
      if (user && accessToken && refreshToken) {
        listed.push({ tokens: { accessToken, refreshToken, accessTokenExpiresAt: 0, user }, activate: true });
      }
      deploymentAccounts.syncListedSessions(target, listed);
    }
    return { accounts: deploymentAccounts.rows(accountTarget()), canSwitch: !cfg.envTargetOverride, localAppUrl: rememberedLocalAppUrl() };

  });
}

type RemoveDeploymentAccountResult =
  | { ok: true }
  | { ok: false; error: "active" | "busy" | "missing" | "remove" };

/**
 * Remove the saved identity from its own persistent cookie partition as well as
 * safeStorage. Without this, thin-mode account import (or a later owner mint)
 * can recreate a connection the user explicitly removed.
 */
async function pruneRemovedAccountCookies(saved: SavedDeploymentAccount): Promise<void> {
  const accountId = saved.tokens.user?.id;
  if (!accountId) return;
  const jar = targetSession(saved.target);
  const read = async (name: string) => (await jar.cookies.get({ url: saved.target.appUrl, name }))[0]?.value ?? null;
  const store = parseAccountStore(await read("accounts_store"));
  const dir = parseAccountDir(await read("accounts_dir"));
  const pruned = pruneAccount(store, dir, accountId);
  for (const spec of buildAccountStoreCookies(saved.target.appUrl, pruned.store, pruned.dir)) {
    await jar.cookies.set(spec);
  }

  const active = parseUserCookieValue(await read("user"));
  if (active?.id !== accountId) return;
  for (const cookie of await jar.cookies.get({ url: saved.target.appUrl })) {
    if (!AUTH_COOKIE_NAMES.includes(cookie.name as typeof AUTH_COOKIE_NAMES[number])) continue;
    await jar.cookies.remove(new URL(cookie.path ?? "/", saved.target.appUrl).href, cookie.name);
  }
}

/** Remove one inactive saved deployment/account pairing; never the open renderer. */
async function removeDeploymentAccount(key: string): Promise<RemoveDeploymentAccountResult> {
  if (cfg.envTargetOverride || changingTarget || selectingAccount || connectingDeployment || removingAccount || recorderOverlay) {
    return { ok: false, error: "busy" };
  }
  removingAccount = true;
  try {
    if (!(await targetOperations.idle())) return { ok: false, error: "busy" };
    const saved = deploymentAccounts.find(key);
    if (!saved) return { ok: false, error: "missing" };
    const current = deploymentAccounts.current(accountTarget());
    if (current && deploymentAccountKey({ target: accountTarget(), tokens: current }) === key) {
      return { ok: false, error: "active" };
    }
    if (deploymentKey(saved.target) === deploymentKey(accountTarget()) && !cfg.bundled) {
      const active = parseUserCookieValue(await readJarCookie("user"));
      if (active?.id && active.id === saved.tokens.user?.id) return { ok: false, error: "active" };
    }
    await pruneRemovedAccountCookies(saved);
    return deploymentAccounts.remove(key) ? { ok: true } : { ok: false, error: "remove" };
  } catch (error) {
    console.warn("Could not remove saved deployment account:", error);
    return { ok: false, error: "remove" };
  } finally {
    removingAccount = false;
  }
}

/** Refresh at the saved destination before committing a switch. */
async function selectDeploymentAccount(key: string, initialRoute?: string, linkRequestId?: string): Promise<SwitchResult> {
  if (changingTarget || selectingAccount || connectingDeployment || removingAccount || recorderOverlay) return { ok: false, error: "switch" };
  selectingAccount = true;
  const sourceView = mainWindow;
  try {
    // Let a rotation already in progress persist before reading saved credentials.
    if (!(await targetOperations.idle())) return { ok: false, error: "switch" };
    const saved = deploymentAccounts.find(key);
    if (!saved) return { ok: false, error: "reauth" };
    const previousConfig = cfg;
    let result: DesktopSession | null;
    try {
      result = await refreshSessionForTarget(saved.target, saved.tokens.refreshToken, true);
    } catch { return { ok: false, error: "switch" }; }
    if (cfg !== previousConfig) return { ok: false, error: "switch" };
    if (!result) {
      deploymentAccounts.remove(key);
      return { ok: false, error: "reauth" };
    }
    const received = parseStoredTokens(serializeTokens(result, Date.now()));
    const tokens = received && deploymentAccounts.rotate(saved.target, saved.tokens, received, false);
    if (!tokens || mainWindow !== sourceView || sourceView?.isDestroyed()) return { ok: false, error: "switch" };
    const installSession = async () => {
      if (!deploymentAccounts.put(saved.target, tokens)) throw new Error("Could not save the selected account");
      if (!cfg.bundled) {
        for (const spec of buildSessionCookies(saved.target.appUrl, { ...result!, user: tokens.user })) {
          await targetSession().cookies.set(spec);
        }
      }
    };
    const route = initialRoute ?? (bundledAvailable() ? "/?resumeWorkspace=1" : undefined);
    const ok = saved.target.kind === "cloud"
      ? await activateTarget("cloud", rememberedLocalAppUrl(), rememberedLocalApiUrl(), rememberedLocalAuth(), installSession, rememberedLocalPublicConfig(), route, linkRequestId)
      : await activateTarget("local", saved.target.appUrl, saved.target.apiUrl, saved.target.auth, installSession, saved.target.publicConfig, route, linkRequestId);
    return ok ? { ok: true } : { ok: false, error: "switch" };
  } finally { selectingAccount = false; }
}

// ── Cloudflare Access Managed OAuth (remote OSS targets) ──────
//
// Access is an edge credential, not a Brian credential. It stays encrypted in
// the main process and is injected only for the exact app origin. The API
// origin continues to use its own Brian Authorization bearer.

const ACCESS_GRANT_FILE_NAME = "cloudflare-access.bin";
const ACCESS_REFRESH_CHECK_INTERVAL_MS = 60 * 1000;
let accessRefreshInFlight: Promise<CloudflareAccessGrant | null> | null = null;
let accessRefreshTimer: ReturnType<typeof setInterval> | null = null;

function accessGrantFile(): string {
  return join(app.getPath("userData"), ACCESS_GRANT_FILE_NAME);
}

function readStoredAccessGrant(): CloudflareAccessGrant | null {
  if (!tokenCipher.isAvailable()) return null;
  try {
    return parseAccessGrant(tokenCipher.decryptString(readFileSync(accessGrantFile())));
  } catch {
    return null;
  }
}

/** Persist only through safeStorage; returning false prevents a doomed relaunch. */
function persistAccessGrant(grant: CloudflareAccessGrant): boolean {
  const blob = encryptBlob(tokenCipher, serializeAccessGrant(grant));
  if (!blob) return false;
  try {
    writeFileSync(accessGrantFile(), blob);
    return true;
  } catch (err) {
    console.warn("Failed to persist Cloudflare Access grant:", err);
    return false;
  }
}

function clearStoredAccessGrant(): void {
  activeAccessGrant = null;
  try {
    rmSync(accessGrantFile(), { force: true });
  } catch {
    /* best-effort */
  }
}

/**
 * Refresh the current grant once. A policy/revocation rejection deletes it;
 * network/5xx failures keep it so the minute tick can retry.
 */
function refreshActiveAccessGrant(force = false): Promise<CloudflareAccessGrant | null> {
  return targetOperations.run(async () => {
    if (accessRefreshInFlight) return accessRefreshInFlight;
    const run = (async (): Promise<CloudflareAccessGrant | null> => {
      const grant = activeAccessGrant;
      if (!grant) return null;
      if (!force && !isAccessGrantExpiring(grant, Date.now())) return grant;
      let refreshed: CloudflareAccessGrant | null;
      try {
        refreshed = await refreshAccessGrant(grant, Date.now(), net.fetch);
      } catch (err) {
        console.warn("Cloudflare Access refresh failed (will retry):", err);
        return grant;
      }
      if (!refreshed) {
        clearStoredAccessGrant();
        accessReauthorizationNeeded = true;
        return null;
      }
      if (!persistAccessGrant(refreshed)) {
        // Keep the in-memory grant for this process, but do not claim durable
        // success. The next user-driven connect will surface secure-storage.
        activeAccessGrant = refreshed;
        return refreshed;
      }
      activeAccessGrant = refreshed;
      return refreshed;
    })();
    accessRefreshInFlight = run;
    void run.finally(() => {
      accessRefreshInFlight = null;
    });
    return run;

  });
}

async function usableAccessGrantFor(appUrl: string): Promise<CloudflareAccessGrant | null> {
  if (!activeAccessGrant) activeAccessGrant = readStoredAccessGrant();
  if (!activeAccessGrant || !accessGrantMatchesApp(activeAccessGrant, appUrl)) return null;
  return refreshActiveAccessGrant();
}

function showAccessApprovalPage(
  res: import("node:http").ServerResponse,
  ok: boolean,
): void {
  res.writeHead(ok ? 200 : 400, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  res.end(`<!doctype html>
<html><head><meta charset="utf-8"><title>Use Brian</title>
<style>body{font:16px system-ui;margin:0;display:grid;place-items:center;min-height:100vh;background:#0d1728;color:#edf8ff}main{text-align:center;max-width:28rem;padding:2rem}p{color:#a9b7c9;line-height:1.5}</style>
</head><body><main><h1>${ok ? "Access approved" : "Access not completed"}</h1>
<p>${ok ? "Return to Use Brian. You can close this tab." : "Return to Use Brian and try connecting again."}</p>
</main></body></html>`);
}

/**
 * Drive one Cloudflare Managed OAuth authorization. The loopback server is
 * bound before dynamic registration so its exact ephemeral redirect URI is
 * what Cloudflare records.
 */
function authorizeCloudflareAccess(
  appUrl: string,
  resourceMetadataUrl: string,
  notify: (state: "browser" | "approved") => void,
): Promise<CloudflareAccessGrant> {
  const { verifier, challenge } = generatePkcePair();
  const state = generateStateNonce();

  return new Promise<CloudflareAccessGrant>((resolveGrant, rejectGrant) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let context:
      | {
          metadata: Awaited<ReturnType<typeof discoverAccessOAuth>>;
          client: Awaited<ReturnType<typeof registerAccessClient>>;
          redirectUri: string;
        }
      | null = null;

    const finish = (err: unknown, grant?: CloudflareAccessGrant): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      server.close();
      if (err) rejectGrant(err);
      else resolveGrant(grant as CloudflareAccessGrant);
    };

    const server = createServer((req, res) => {
      void (async () => {
        const callback = req.url ? parseAccessLoopbackCallback(req.url, state) : null;
        if (!callback) {
          res.writeHead(404, {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end("Not found");
          return;
        }
        if (!context || callback.kind === "error") {
          showAccessApprovalPage(res, false);
          finish(
            new AccessOAuthError(
              "token-rejected",
              callback.kind === "error"
                ? `Access authorization failed (${callback.error}).`
                : "Access authorization state was unavailable.",
            ),
          );
          return;
        }
        try {
          const grant = await exchangeAccessCode(
            {
              metadata: context.metadata,
              client: context.client,
              redirectUri: context.redirectUri,
              code: callback.code,
              verifier,
              nowMs: Date.now(),
            },
            net.fetch,
          );
          if (!persistAccessGrant(grant)) {
            throw new AccessOAuthError(
              "token-failed",
              "The OS keychain is unavailable, so the Access grant cannot be stored securely.",
            );
          }
          activeAccessGrant = grant;
          accessReauthorizationNeeded = false;
          notify("approved");
          showAccessApprovalPage(res, true);
          finish(null, grant);
        } catch (err) {
          showAccessApprovalPage(res, false);
          finish(err);
        }
      })();
    });

    server.on("error", (err) => finish(err));
    timer = setTimeout(
      () => finish(new AccessOAuthError("token-rejected", "Access authorization timed out.")),
      LOOPBACK_SERVER_TTL_MS,
    );
    server.listen(0, "127.0.0.1", () => {
      void (async () => {
        try {
          const port = (server.address() as AddressInfo).port;
          const redirectUri = buildAccessLoopbackRedirectUri(port);
          const metadata = await discoverAccessOAuth(appUrl, resourceMetadataUrl, net.fetch);
          const client = await registerAccessClient(metadata, redirectUri, net.fetch);
          context = { metadata, client, redirectUri };
          notify("browser");
          await shell.openExternal(
            buildAccessAuthorizationUrl({ metadata, client, redirectUri, challenge, state }),
          );
        } catch (err) {
          finish(err);
        }
      })();
    });
  });
}

const downloadPolicySessions = new WeakSet<ReturnType<typeof targetSession>>();
function installSessionPolicies(): void {
  const policyCfg = cfg;
    // Chromium-level media (mic) permission: use the same capture-origin policy
    // as display media. A packaged renderer requests from its full file:/// URL,
    // not policyCfg.appOrigin, so it is trusted only while that bundle is active.
    // macOS OS-level consent remains separate (`askForMediaAccess` in
    // `summonAndRecord`). Everything else keeps Electron's default-allow,
    // unchanged from the no-handler behavior.
    targetSession().setPermissionRequestHandler((_wc, permission, callback, details) => {
      if (gatewayWindow && !gatewayWindow.isDestroyed() && _wc.id === gatewayWindow.webContents.id) {
        callback(false);
        return;
      }
      if (permission === "media") {
        callback(
          isTrustedCaptureOrigin(
            details.requestingUrl ?? "",
            policyCfg.appOrigin,
            bundledAvailable(),
          ),
        );
        return;
      }
      callback(true);
    });

    // A file:// renderer has the opaque Origin `null`. Keep webSecurity enabled,
    // but bridge CORS only in bundled mode and only for the configured API. A
    // preflight may not carry frame identity. Its headers only negotiate the
    // method; credentialed actual replies still require the trusted top frame.
    targetSession().webRequest.onHeadersReceived((details, callback) => {
      if (
        shouldBridgeBundledCors({
          bundled: policyCfg.bundled,
          requestUrl: details.url,
          apiUrl: policyCfg.apiUrl,
        })
      ) {
        const appWindow = [mainWindow, desktopChatWindow].find((win) =>
          win && !win.isDestroyed() && !win.webContents.isDestroyed() &&
          details.webContentsId === win.webContents.id &&
          win.webContents.getURL().split(/[?#]/, 1)[0] === pathToFileURL(BUNDLE_INDEX).href);
        const trustedFrame = Boolean(appWindow && details.frame === appWindow.webContents.mainFrame);
        const unidentifiedPreflight = details.method === "OPTIONS" && details.frame === undefined &&
          details.webContentsId === undefined && details.webContents === undefined;
        callback({
          responseHeaders: bridgeBundledCorsHeaders(details.responseHeaders, {
            // Match the preload's local-target flag without granting cookie
            // reads to opaque Home app subframes or gateway windows.
            includeCredentials: policyCfg.target === "local"
              ? policyCfg === cfg && (trustedFrame || unidentifiedPreflight)
              : undefined,
          }),
        });
        return;
      }
      callback({});
    });

    // The gateway window is an authentication surface, never a download or app
    // surface. Session-level hooks can identify its WebContents without granting
    // remote identity pages any native bridge.
    if (!downloadPolicySessions.has(targetSession())) targetSession().on("will-download", (event, _item, webContents) => {
      if (gatewayWindow && !gatewayWindow.isDestroyed() && webContents?.id === gatewayWindow.webContents.id) {
        event.preventDefault();
      }
    });

    downloadPolicySessions.add(targetSession());

    // Catch expiry on renderer REST/SSE requests as well as main-frame redirects.
    // The failed request may retry according to its own policy; this restores the
    // shared gateway session without reloading potentially unsaved app state.
    targetSession().webRequest.onBeforeRedirect((details) => {
      if (policyCfg.target !== "local") return;
      // session.fetch probes have no WebContents and must never trigger their
      // own recovery hook; only renderer/main-window traffic belongs here.
      if (details.webContentsId === undefined || !isCurrentAccountSender(details.webContentsId)) return;
      if (
        gatewayWindow &&
        !gatewayWindow.isDestroyed() &&
        details.webContentsId === gatewayWindow.webContents.id
      ) {
        return;
      }
      try {
        const sourceOrigin = new URL(details.url).origin;
        const destinationOrigin = new URL(details.redirectURL).origin;
        const apiOrigin = new URL(policyCfg.apiUrl).origin;
        if (
          (sourceOrigin === policyCfg.appOrigin || sourceOrigin === apiOrigin) &&
          isAllowedGatewayNavigation(details.redirectURL, details.url)
        ) {
          void recoverBackgroundGatewayRequest(details.url);
        }
      } catch {
        // Ignore malformed redirect metadata; Chromium will fail it normally.
      }
    });

    targetSession().webRequest.onCompleted((details) => {
      if (policyCfg.target !== "local" || details.webContentsId === undefined || !isCurrentAccountSender(details.webContentsId)) return;
      if (
        gatewayWindow &&
        !gatewayWindow.isDestroyed() &&
        details.webContentsId === gatewayWindow.webContents.id
      ) {
        return;
      }
      try {
        const sourceOrigin = new URL(details.url).origin;
        const apiOrigin = new URL(policyCfg.apiUrl).origin;
        const contentType = Object.entries(details.responseHeaders ?? {}).find(
          ([name]) => name.toLowerCase() === "content-type",
        )?.[1];
        const isHtmlChallenge =
          details.resourceType !== "mainFrame" &&
          contentType?.some((value) => value.toLowerCase().includes("text/html")) === true;
        if (
          (sourceOrigin === policyCfg.appOrigin || sourceOrigin === apiOrigin) &&
          ([401, 403, 407].includes(details.statusCode) || isHtmlChallenge)
        ) {
          void recoverBackgroundGatewayRequest(details.url);
        }
      } catch {
        // Ignore malformed completion metadata.
      }
    });

    // Chromium still requires video for getDisplayMedia. Audio-only intent
    // grants the app's own frame, avoiding a physical screen startup entirely.
    // Explicit video capture keeps the selected screen/window source.
    targetSession().setDisplayMediaRequestHandler((request, callback) => {
      const frame = request.frame;
      const owner = frame ? webContents.fromFrame(frame) : null;
      const trusted = isTrustedCaptureOrigin(
        request.securityOrigin,
        policyCfg.appOrigin,
        bundledAvailable(),
      );
      if (!trusted || !frame || frame !== frame.top || !owner ||
          !isCurrentAccountSender(owner.id) || !request.audioRequested || !request.videoRequested) {
        callback({});
        return;
      }
      const preparation = capturePreparations.take(owner.id, frame);
      if (preparation.kind === "denied") {
        console.warn("[capture] Missing or stale capture preparation");
        callback({});
        return;
      }
      const pickedId = requestedCaptureSourceId;
      requestedCaptureSourceId = null;
      const intent = preparation.kind === "prepared" ? preparation.intent
        : { kind: "legacy" as const, sourceId: pickedId };
      void resolveDisplayCapture({
        intent,
        frame,
        primaryDisplayId: screen.getPrimaryDisplay().id,
        getSources: (types) => desktopCapturer.getSources({
          types,
          thumbnailSize: { width: 0, height: 0 },
          fetchWindowIcons: false,
        }),
      }).then((grant) => callback(grant)).catch((cause: unknown) => {
        console.warn("[capture] Source grant failed", {
          kind: intent.kind,
          errorName: cause instanceof Error ? cause.name : "UnknownError",
          errorMessage: cause instanceof Error ? cause.message.slice(0, 500) : "Capture source unavailable",
        });
        callback({});
      });
    });

}

/** Install the exact-origin request hook before the first app navigation. */
function installAccessRequestHook(): void {
  targetSession().webRequest.onBeforeSendHeaders(
    { urls: [`${cfg.appOrigin}/*`] },
    (details, callback) => {
      const authorization = accessAuthorizationForUrl(activeAccessGrant, details.url);
      if (authorization) {
        for (const name of Object.keys(details.requestHeaders)) {
          if (name.toLowerCase() === "authorization") delete details.requestHeaders[name];
        }
        details.requestHeaders.Authorization = authorization;
      }
      callback({ requestHeaders: details.requestHeaders });
    },
  );
}

function showAccessReauthorization(): void {
  if (!mainWindow || mainWindow.isDestroyed() || cfg.target !== "local") return;
  const win = mainWindow;
  void loadApp(win, { accountEntry: "access" }).then(() => {
    if (!win.isDestroyed()) {
      win.webContents.send("Use Brian:choose-deployment", cfg.appUrl);
      focusWindow(win);
    }
  });
}

function startAccessGrantKeepalive(): void {
  if (accessRefreshTimer) return;
  accessRefreshTimer = setInterval(() => {
    if (changingTarget) return;
    void (async () => {
      const before = activeAccessGrant;
      const after = await refreshActiveAccessGrant();
      if (before && !after && accessReauthorizationNeeded) showAccessReauthorization();
    })();
  }, ACCESS_REFRESH_CHECK_INTERVAL_MS);
}

/**
 * Restore/refresh the edge grant before any BrowserWindow request. If a remote
 * target is protected but the grant is absent/dead, hold on the local setup
 * landing so Chromium never chases the traditional Access login redirect.
 */
async function prepareAccessForStartup(): Promise<void> {
  return targetOperations.run(async () => {
    activeAccessGrant = readStoredAccessGrant();
    if (activeAccessGrant && !accessGrantMatchesApp(activeAccessGrant, cfg.appUrl)) {
      activeAccessGrant = null;
    }
    if (activeAccessGrant) await refreshActiveAccessGrant();
    if (cfg.target !== "local" || new URL(cfg.appUrl).protocol !== "https:") return;
    const discovery = await fetchDeclaredApiUrl(cfg.appUrl, activeAccessGrant);
    if (discovery.kind === "managed-oauth" || discovery.kind === "legacy-access") {
      accessReauthorizationNeeded = true;
    }

  });
}

/** How long an unattended sign-in's loopback server stays open before teardown. */
const LOOPBACK_SERVER_TTL_MS = 5 * 60 * 1000;

/** Tear down the ephemeral sign-in server (if any) and cancel its timeout. */
function closeAuthServer(): void {
  if (authServerTimer) {
    clearTimeout(authServerTimer);
    authServerTimer = null;
  }
  if (authServer) {
    authServer.close();
    authServer = null;
  }
  pendingState = null;
}

/** Tear down the ephemeral connector-connect loopback server (if any). */
function closeConnectorServer(): void {
  if (connectorServerTimer) {
    clearTimeout(connectorServerTimer);
    connectorServerTimer = null;
  }
  if (connectorServer) {
    connectorServer.close();
    connectorServer = null;
  }
}

/**
 * Open the system browser to complete OAuth. The single-use code returns over an
 * ephemeral `http://127.0.0.1:<port>/cb` loopback redirect (RFC 8252 §7.3) — this
 * works in an unpackaged dev run, unlike the `usebrian://auth` scheme. If the
 * loopback server can't bind, fall back to the scheme (packaged builds only).
 */
function startSignIn(opts: NativeSignInOptions = {}): boolean {
  if (changingTarget || signInState.phase === "exchanging") return false;
  const source = accountTarget();
  const destination = opts.destination ? parseAuthDestinationBinding({ source: {
    kind: source.kind, appUrl: source.appUrl, apiUrl: source.apiUrl, auth: source.auth,
  }, target: opts.destination }) : undefined;
  if (opts.destination && !destination) return false;
  if (signInState.phase === "browser" && authStartUrl
    && (destination ? pendingAuthDestination && deploymentKey(destination.target) === deploymentKey(pendingAuthDestination.target) : !pendingAuthDestination)) {
    openSignInBrowser(authStartUrl); return true;
  }
  cancelSignIn();
  const generation = authGeneration;
  const target = cfg;
  authLastOptions = opts;
  pendingAuthDestination = destination;
  const authenticationTarget = destination?.target ?? source;
  const win = mainWindow;
  const current = win && isAppPage(win) ? new URL(win.webContents.getURL()) : null;
  const route = current?.protocol === "file:" ? current.hash.slice(1) : current ? current.pathname + current.search + current.hash : "";
  const originalUser = readStoredTokens()?.user?.id ?? opts.userId;
  pendingAuthIntent = opts.addAccount || destination ? undefined : parseAuthReturnIntent({ appUrl: cfg.appUrl, apiUrl: cfg.apiUrl, route, ...(originalUser ? { userId: originalUser } : {}) });
  publishSignInState("browser");
  const { verifier, challenge } = generatePkcePair();
  pendingVerifier = verifier;
  pendingAddAccount = opts.addAccount ?? false;
  pendingState = generateStateNonce();
  // Capture once so the async closures below can't read a flag mutated by a
  // later sign-in started before this one's callback fires.
  const addAccount = pendingAddAccount;
  try {
    writeFileSync(
      pendingVerifierFile(),
      serializePendingVerifier(verifier, Date.now(), addAccount, pendingAuthIntent, destination),
    );
  } catch (err) {
    console.warn("Failed to persist sign-in state:", err);
  }

  const state = pendingState;
  const server = createServer((req, res) => {
    if (generation !== authGeneration || target !== cfg) { res.writeHead(410); res.end(); return; }
    // A non-/cb request (e.g. favicon) or a stale/forged `state` parses to null:
    // reply 404 and leave the server open. A real callback 302s the browser to
    // the branded canvas page (so the bare loopback URL + code never linger in
    // the address bar), tears the server down, then finishes sign-in.
    const cb = req.url ? parseLoopbackCallback(req.url, state) : null;
    if (!cb) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("Not found");
      return;
    }
    res.writeHead(302, {
      Location: buildSignedInPageUrl(authenticationTarget.appUrl, { error: cb.kind !== "code" }),
      "Cache-Control": "no-store",
    });
    res.end();
    closeAuthServer();
    if (cb.kind === "code") void completeSignIn(cb.code);
    else cancelSignIn("error");
  });
  server.on("error", (err) => {
    // Bind failure — fall back to the custom scheme (works on packaged builds).
    console.warn("Loopback sign-in server failed; falling back to scheme:", err);
    closeAuthServer();
    if (generation !== authGeneration || target !== cfg) return;
    authStartUrl = buildDesktopAuthStartUrl(authenticationTarget.appUrl, challenge, { addAccount });
    authServerTimer = setTimeout(() => cancelSignIn("error"), LOOPBACK_SERVER_TTL_MS);
    openSignInBrowser(authStartUrl);
  });
  authServer = server;
  authServerTimer = setTimeout(() => cancelSignIn("error"), LOOPBACK_SERVER_TTL_MS);
  server.listen(0, "127.0.0.1", () => {
    const port = (server.address() as AddressInfo).port;
    if (generation !== authGeneration || target !== cfg) return;
    authStartUrl = buildDesktopAuthStartUrl(authenticationTarget.appUrl, challenge, {
      redirectUri: buildLoopbackRedirectUri(port), state, addAccount,
    });
    openSignInBrowser(authStartUrl);
  });
  return true;
}

async function completeSignIn(code: string): Promise<void> {
  if (browserIdentityChanging) return;
  browserIdentityChanging = true;
  try { await completeSignInImpl(code); }
  finally { browserIdentityChanging = false; }
}

async function completeSignInImpl(code: string): Promise<void> {
  const generation = authGeneration;
  const target = cfg;
  const staged: { current?: { target: AccountTarget; session: DesktopSession; route?: string } } = {};
  await targetOperations.run(async () => {
    if (generation !== authGeneration || target !== cfg) return;
    // In-memory state is authoritative for the loopback transport (same process);
    // the persisted blob covers the cross-process `usebrian://auth` fallback. Both
    // carry the add-account intent so the right process knows to stash vs replace.
    const pending = pendingVerifier
      ? { verifier: pendingVerifier, addAccount: pendingAddAccount, intent: pendingAuthIntent, destination: pendingAuthDestination }
      : readPersistedVerifier();
    if (!pending) {
      publishSignInState("error");
      return;
    }
    const { verifier, addAccount, intent, destination } = pending;
    if (destination && deploymentKey(destination.source) !== deploymentKey(accountTarget())) { cancelSignIn("error"); return; }
    pendingAuthDestination = destination;
    if (destination) authLastOptions = { destination: destination.target };
    const authenticationTarget = destination?.target ?? accountTarget();
    if (!destination) embeddedBrowser.dispose();
    if (intent && (intent.appUrl !== cfg.appUrl || intent.apiUrl !== cfg.apiUrl)) { cancelSignIn("error"); return; }
    publishSignInState("exchanging");
    pendingVerifier = null;
    pendingAddAccount = false;
    clearPersistedVerifier();
    closeAuthServer(); // idempotent — the loopback path already closed it
    try {
      const abort = new AbortController();
      authExchangeAbort = abort;
      const fetch = destination
        ? gatewayContext(destination.target, await usableAccessGrantFor(destination.target.appUrl)).fetch
        : cfg.target === "local" ? authenticatedSessionFetch : undefined;
      if (generation !== authGeneration || target !== cfg) return;
      const result = await exchangeCode(
        authenticationTarget.apiUrl,
        code,
        verifier,
        fetch,
        abort.signal,
      );
      if (authExchangeAbort === abort) authExchangeAbort = null;
      if (generation !== authGeneration || target !== cfg) return;
      if (!result.user?.id) throw new Error("Sign-in did not return an account identity");
      const currentUser = destination ? undefined : cfg.bundled ? readStoredTokens()?.user?.id : parseUserCookieValue(await readJarCookie("user"))?.id;
      if (generation !== authGeneration || target !== cfg) return;
      const route = intent && (!intent.userId || intent.userId === result.user.id) ? intent.route : undefined;
      if (destination || currentUser && currentUser !== result.user.id) {
        const selectedTarget = destination?.target ?? accountTarget();
        const tokens = parseStoredTokens(serializeTokens(result, Date.now()));
        if (!tokens || !deploymentAccounts.put(selectedTarget, tokens, false)) throw new Error("Could not save the account securely");
        staged.current = { target: selectedTarget, session: result, route };
        return; // Drain this operation before replacing the old account windows.
      }
      // The chat window keeps rendering only a restore proven to be its own
      // identity; otherwise it closes before the restored credentials land.
      const restore: ChatWindowIdentityTransition = { kind: "session-restored", restoredUserId: result.user.id,
        previousUserId: currentUser ?? null, intendedUserId: intent?.userId ?? null };
      if (!(await retireDesktopChatForIdentityChange(restore))) { publishSignInState("error"); return; }
      if (generation !== authGeneration || target !== cfg) return;
      const sameIdentity = chatWindowSurvivesIdentityChange(restore);
      if (cfg.bundled) {
        // Saving the new identity preserves every previously saved account.
        if (!persistSession(result)) {
          clearStoredTokens();
          throw new Error("Use Brian could not securely store your session. Please try again.");
        }
      } else {
        // Add-account: stash the active account into the saved-account store before
        // its canonical trio is overwritten with the new account. At capacity we
        // keep the current session untouched and surface the cap.
        if (addAccount && !(await stashCurrentAccount(result))) {
          dialog.showErrorBox(
            "Can't add account",
            `You can keep up to ${MAX_ACCOUNTS} accounts signed in at once. Sign out of one first.`,
          );
          focusWindow(ensureWindow());
          return;
        }
        for (const spec of buildSessionCookies(cfg.appUrl, result)) {
          await targetSession().cookies.set(spec);
        }
      }
      if (!sameIdentity) forgetCompanionContext();
      const win = ensureWindow();
      for (const accountWindow of [mainWindow, desktopChatWindow]) {
        if (accountWindow && !accountWindow.isDestroyed() && isAppPage(accountWindow)) {
          accountWindow.webContents.send("Use Brian:session-restored");
        }
      }
      publishSignInState("idle");
      authStartUrl = null; pendingAuthIntent = undefined; pendingAuthDestination = undefined;
      await loadApp(win, route ? { route } : {});
      focusWindow(win); // focus AFTER the reload so the fresh contents take input
      const pendingLink = linkNavigation.state();
      if (pendingLink) linkNavigation.retry(pendingLink.requestId);
    } catch (err) {
      if (generation === authGeneration && target === cfg) { console.warn("Desktop sign-in failed", err); publishSignInState("error"); }
    }

  });
  if (staged.current) {
    if (generation !== authGeneration || target !== cfg) return;
    const selected = staged.current;
    const ok = await activateTarget(selected.target.kind, selected.target.appUrl, selected.target.apiUrl,
      selected.target.auth, async () => {
        if (!cfg.bundled) for (const spec of buildSessionCookies(selected.target.appUrl, selected.session)) {
          await targetSession(selected.target).cookies.set(spec);
        }
        if (!persistSession(selected.session)) throw new Error("Could not save the selected account");
      }, selected.target.publicConfig, selected.route);
    if (!ok) publishSignInState("error", selected.target.appUrl);
    else { const link = linkNavigation.state(); if (link) linkNavigation.retry(link.requestId); }
  }
}

// ── Connector OAuth (Google / Notion) — RFC 8252 loopback, mirrors sign-in ──
//
// The renderer (connectors page) hands us the provider authorize URL over the
// `connect-connector` IPC. We start an ephemeral loopback, append our loopback +
// a state nonce to the URL, and open consent in the SYSTEM browser. The app-web
// callback forwards the code back over loopback; we exchange + store it via the
// API with our OWN session, then navigate the app window to the connectors page.
// Spec: docs/architecture/features/app-desktop.md → "Connector OAuth".

/** Use the same identity source that serves the initiating renderer. */
async function currentConnectorSession() {
  if (cfg.bundled) {
    const tokens = readStoredTokens();
    return { accessToken: tokens?.accessToken, userId: tokens?.user?.id };
  }
  const [accessToken, user] = await Promise.all([readJarCookie("access_token"), readJarCookie("user")]);
  return { accessToken, userId: parseUserCookieValue(user)?.id };
}

async function navigateToConnectors(
  workspaceId: string,
  opts: { connector?: string; instanceId?: string; error?: string },
): Promise<void> {
  const win = ensureWindow();
  const route = buildConnectorsReturnPath(workspaceId, opts);
  try {
    await loadApp(win, { route });
  } catch (error) {
    if (!bundledAvailable() || !(await windowLandsOnRoute(win, route))) throw error;
  }
  focusWindow(win);
}

async function startConnectorConnect(raw: unknown): Promise<void> {
  const target = cfg;
  const req = parseConnectRequest(raw, target.appOrigin);
  if (!req) {
    dialog.showErrorBox("Connection failed", "The connector's callback address does not match this deployment.");
    return;
  }

  closeConnectorServer();
  const attempt = ++connectorAttempt;
  const credential = credentialGeneration;
  const current = () => attempt === connectorAttempt && target === cfg && credential === credentialGeneration &&
    !changingTarget && !browserIdentityChanging && !selectingAccount;
  const initiating = await currentConnectorSession();
  if (!current()) return;
  if (!initiating.accessToken) {
    dialog.showErrorBox("Connection failed", "Please sign in first, then reconnect.");
    return;
  }

  const nonce = generateConnectorNonce();
  const server = createServer(async (r, res) => {
    const cb = r.url ? parseLoopbackCallback(r.url, nonce) : null;
    if (!cb || server !== connectorServer) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("Not found");
      return;
    }
    // Consume the nonce before any asynchronous exchange or store.
    closeConnectorServer();
    const finishBrowser = (error: boolean) => {
      res.writeHead(302, {
        Location: buildConnectorConnectedPageUrl(target.appUrl, { error }),
        "Cache-Control": "no-store",
      });
      res.end();
    };
    try {
      await targetOperations.run(async () => {
        const active = await currentConnectorSession();
        const sameUser = initiating.userId ? initiating.userId === active.userId : initiating.accessToken === active.accessToken;
        if (!current() || !active.accessToken || !sameUser) {
          finishBrowser(true);
          return;
        }
        if (cb.kind !== "code") {
          finishBrowser(true);
          dialog.showErrorBox("Connection failed", `Connecting didn't complete (${cb.error}).`);
          await navigateToConnectors(req.workspaceId, { error: cb.error });
          return;
        }
        const instanceId = await exchangeAndStore(target.apiUrl, active.accessToken, { ...req, code: cb.code }, authenticatedSessionFetch);
        finishBrowser(false);
        if (current()) await navigateToConnectors(req.workspaceId, { connector: req.connector, instanceId });
      });
    } catch (err) {
      if (!res.writableEnded) finishBrowser(true);
      if (current()) dialog.showErrorBox("Connection failed", err instanceof Error ? err.message : String(err));
    }
  });
  const failedToStart = () => {
    if (server !== connectorServer) return;
    closeConnectorServer();
    if (current()) dialog.showErrorBox("Connection failed", "Could not start the connection. Please try again.");
  };
  server.on("error", failedToStart);
  connectorServer = server;
  connectorServerTimer = setTimeout(closeConnectorServer, LOOPBACK_SERVER_TTL_MS);
  server.listen(0, "127.0.0.1", () => {
    if (server !== connectorServer) return;
    const port = (server.address() as AddressInfo).port;
    const state = buildDesktopConnectorState({
      ...req,
      nonce,
      loopback: buildLoopbackRedirectUri(port),
    });
    void shell.openExternal(buildConnectorAuthorizeUrl(req.authorizeUrl, state)).catch(failedToStart);
  });
}

/**
 * Add-account stash: fold the current active account into the saved-account
 * store before its canonical cookies are overwritten with the newly
 * authenticated `next` session, then add `next`. Returns `false` (writing
 * nothing) when the store is at capacity and `next` is brand-new — the caller
 * keeps the active session and surfaces the cap. A session with no usable id
 * can't be keyed, so it falls through to a plain replace (`true`).
 */
async function stashCurrentAccount(next: DesktopSession): Promise<boolean> {
  return targetOperations.run(async () => {
    if (!next.user?.id) return true; // unkeyable — replace, as the single-account path always did
    const prevRefresh = await readJarCookie("refresh_token");
    const prevUser = parseUserCookieValue(await readJarCookie("user"));
    const prev: AccountCredential | null =
      prevRefresh && prevUser ? { account: prevUser, refreshToken: prevRefresh } : null;
    const res = stashAndAddAccount(
      await readAccountStoreFromJar(),
      await readAccountDirFromJar(),
      prev,
      {
        account: {
          id: next.user.id,
          name: next.user.name,
          email: next.user.email,
          avatarUrl: next.user.avatarUrl,
        },
        refreshToken: next.refreshToken,
      },
    );
    if (res.atCapacity) return false;
    await writeAccountStoreToJar(res.store, res.dir);
    return true;

  });
}

/**
 * Switch the active account to `accountId` (the renderer's switcher row). The
 * shell can't delegate to the primary's `switch-account-and-return` (an external
 * origin, opened in the system browser), so it does the same work locally:
 * refresh with the chosen account's stored token and reinstall the canonical
 * trio, with the R1 write-back of the account being switched away from. Mirrors
 * `apps/web/src/app/api/auth/switch-account-and-return/route.ts`.
 */
async function switchAccount(accountId: string): Promise<SwitchResult> {
  if (browserIdentityChanging) return { ok: false, error: "switch" };
  browserIdentityChanging = true;
  embeddedBrowser.dispose();
  try { return await switchAccountImpl(accountId); }
  finally { browserIdentityChanging = false; }
}

async function switchAccountImpl(accountId: string): Promise<SwitchResult> {
  if (removingAccount) return { ok: false, error: "switch" };
  // Bundled mode authenticates with a single Bearer token, not the cookie store.
  if (cfg.bundled) {
    const row = deploymentAccounts.rows(accountTarget()).find((account) => {
      const saved = deploymentAccounts.find(account.key);
      return account.id === accountId && saved && deploymentKey(saved.target) === deploymentKey(accountTarget());
    });
    return row ? selectDeploymentAccount(row.key) : { ok: false, error: "reauth" };
  }

  if (sessionRefreshInFlight) await sessionRefreshInFlight;
  // Retire the chat window before the new identity can become active, and
  // outside the operation queue so any unload work settles under the old one.
  if (!(await retireDesktopChatForIdentityChange({ kind: "account-switch" }))) return { ok: false, error: "switch" };
  return targetOperations.run(async () => {
    const store = await readAccountStoreFromJar();
    const dir = await readAccountDirFromJar();
    const stored = store[accountId];
    if (!stored) return { ok: false, error: "reauth" };

    // R1 — capture the current active account's latest jar token so it's written
    // back (the keep-alive may have rotated it since it was last stored).
    const curRefresh = await readJarCookie("refresh_token");
    const curUser = parseUserCookieValue(await readJarCookie("user"));
    const prevActive: AccountCredential | null =
      curRefresh && curUser ? { account: curUser, refreshToken: curRefresh } : null;

    let result: DesktopSession | null;
    try {
      result = await refreshSessionForTarget(accountTarget(), stored);
    } catch (err) {
      console.warn("Account switch refresh failed (transient):", err);
      return { ok: false, error: "switch" }; // keep the active session; let the user retry
    }
    if (!result) {
      // Stored token is dead (revoked / >30d idle). Prune so the row stops
      // offering a broken switch; the active session is left untouched.
      const pruned = pruneAccount(store, dir, accountId);
      await writeAccountStoreToJar(pruned.store, pruned.dir);
      return { ok: false, error: "reauth" };
    }

    const switchedAccount: AccountDirEntry = result.user
      ? {
          id: result.user.id,
          name: result.user.name,
          email: result.user.email,
          avatarUrl: result.user.avatarUrl,
        }
      : dir.find((e) => e.id === accountId) ?? { id: accountId, name: "", email: "" };
    const rotated = applySwitchRotation(store, dir, prevActive, {
      account: switchedAccount,
      refreshToken: result.refreshToken,
    });
    await writeAccountStoreToJar(rotated.store, rotated.dir);
    for (const spec of buildSessionCookies(cfg.appUrl, result)) {
      await targetSession().cookies.set(spec);
    }
    forgetCompanionContext();
    const win = ensureWindow();
    await loadApp(win); // reload so the new account's workspace/page resolves cleanly
    focusWindow(win);
    return { ok: true };
  });
}

async function signOut(): Promise<void> {
  if (browserIdentityChanging) return;
  browserIdentityChanging = true;
  embeddedBrowser.dispose();
  try { await signOutImpl(); }
  finally { browserIdentityChanging = false; }
}

async function signOutImpl(): Promise<void> {
  if (removingAccount) return;
  // Before any credential state changes: a vetoed chat-window unload (unsaved
  // work) cancels the sign-out and shows that window instead.
  if (!(await retireDesktopChatForIdentityChange({ kind: "sign-out" }))) { revealDesktopChat(); return; }
  forgetCompanionContext();
  cancelSignIn();
  ++credentialGeneration;
  notifyNativeSessionCleared("logout");
  return targetOperations.run(async () => {
    const pendingLink = linkNavigation.state();
    if (pendingLink) linkNavigation.cancel(pendingLink.requestId);
    if (!cfg.bundled) {
      const active = parseUserCookieValue(await readJarCookie("user"));
      const row = deploymentAccounts.rows(accountTarget()).find((entry) => entry.active && entry.id === active?.id);
      if (row) deploymentAccounts.remove(row.key);
    }
    if (cfg.bundled) {
      // Remove only this account; other deployments remain available.
      clearStoredTokens("logout");
      const win = ensureWindow();
      await loadApp(win);
      focusWindow(win);
      return;
    }

    // "Log out" signs out only the ACTIVE account and switches into the next
    // saved one — the jar-local mirror of the web's `/api/auth/logout?scope=active`.
    // Same machinery as `switchAccount`, minus the R1 write-back of the account
    // we're signing out: it's dropped from the store rather than kept. A dead
    // candidate token is pruned and the next tried; a full sign-out (clear the
    // trio AND the store) is the fallback when nothing remains to switch into.
    const activeUser = parseUserCookieValue(await readJarCookie("user"));
    const plan = planActiveLogout(
      await readAccountStoreFromJar(),
      await readAccountDirFromJar(),
      activeUser?.id ?? null,
    );
    const store = plan.store;
    let dir = plan.dir;

    for (const nextId of plan.candidates) {
      const token = store[nextId];
      if (!token) continue;
      let result: DesktopSession | null;
      try {
        result = await refreshSessionForTarget(accountTarget(), token);
      } catch (err) {
        console.warn("Logout switch refresh failed (transient):", err);
        continue; // try the next candidate; don't prune a maybe-good token
      }
      if (!result) {
        delete store[nextId]; // dead stored token — prune and try the next
        dir = dir.filter((e) => e.id !== nextId);
        continue;
      }
      const switched: AccountDirEntry = result.user
        ? {
            id: result.user.id,
            name: result.user.name,
            email: result.user.email,
            avatarUrl: result.user.avatarUrl,
          }
        : dir.find((e) => e.id === nextId) ?? { id: nextId, name: "", email: "" };
      store[switched.id] = result.refreshToken; // R1 for the now-active account
      dir = upsertAccountDir(dir, switched);
      await writeAccountStoreToJar(store, dir);
      for (const spec of buildSessionCookies(cfg.appUrl, result)) {
        await targetSession().cookies.set(spec);
      }
      const win = ensureWindow();
      await loadApp(win); // reload as the switched-into account
      focusWindow(win);
      return;
    }

    // No saved account left to switch into → full sign-out.
    for (const name of AUTH_COOKIE_NAMES) {
      await targetSession().cookies.remove(cfg.appUrl, name);
    }
    for (const name of ACCOUNT_STORE_COOKIE_NAMES) {
      await targetSession().cookies.remove(cfg.appUrl, name);
    }
    // Reloading re-seeds the (now empty) renderer auth, which redirects to login:
    // in the thin shell canvas 302s to /login (intercepted to start the PKCE flow);
    // in bundled mode the preload seeds no token and `desktopAuthSource` calls
    // `redirectToLogin()` → `signIn()`.
    const win = ensureWindow();
    focusWindow(win);
    await loadApp(win);

  });
}

// ── Session keep-alive (thin shell) ────────────────────────────
//
// The shell owns its session lifetime end to end: the web's production refresh
// (a full-page bounce to the auth primary) can never run in-window here, so
// without this the session hard-dies on every 1h access-token expiry and the
// user is thrown back to sign-in. A periodic tick rotates the JWT pair against
// the API directly and rewrites the jar cookies; `handleNavigation` intercepts
// any refresh bounce that still fires as the fallback. Spec:
// docs/architecture/features/app-desktop.md → "Session lifetime".

async function readJarCookie(name: string): Promise<string | null> {
  const cookies = await targetSession().cookies.get({ url: cfg.appUrl, name });
  return cookies[0]?.value ?? null;
}

/** Session presence across the shell's two auth stores. */
async function hasPersistedSession(): Promise<boolean> {
  return cfg.bundled ? readStoredTokens() !== null : (await readJarCookie("refresh_token")) !== null;
}

/**
 * Return the currently visible, trusted app URL. A cancelled auth navigation
 * leaves this document alive, so a transient refresh can preserve its cached
 * brain content instead of replacing it with a landing page.
 */
function currentTrustedAppUrl(win: AppPage): string | null {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return null;
  const currentUrl = win.webContents.getURL();
  if (classifyNavigation(currentUrl, cfg.appOrigin) !== "internal") return null;
  if (decideLoginAction(currentUrl, { auth: cfg.targetAuth, appOrigin: cfg.appOrigin }) !== "none") {
    return null;
  }
  return currentUrl;
}

/**
 * A `/login` redirect is not proof that the user signed out. If the durable
 * refresh credential still exists, join the shell's single-flight refresh and
 * resume the document that was visible before the redirect. Only an absent or
 * definitively rejected credential reaches the main app account view.
 */
async function recoverCloudSessionOrSignIn(resumeUrl: string | null): Promise<void> {
  return targetOperations.run(async () => {
    const action = decideLoginRecoveryAction("pkce", await hasPersistedSession());
    if (action !== "recover-session") {
      promptSignIn();
      return;
    }

    if (cfg.bundled) {
      // Bundled mode refreshes through the renderer's Bearer-token source. A
      // stored credential means this navigation raced that source; reload the
      // local bundle rather than presenting a false sign-out.
      await loadApp(ensureWindow());
      return;
    }

    await resumeAfterRefresh(resumeUrl ?? cfg.appUrl, {
      preserveLoadedContent: resumeUrl !== null,
    });

  });
}

// ── Saved-account store (jar I/O) ──────────────────────────────
// The shell's host-only copy of the web's `accounts_store`/`accounts_dir`. Pure
// reads/transforms live in `desktop-accounts.ts`; only the jar I/O is here.

async function readAccountStoreFromJar(): Promise<AccountStore> {
  return parseAccountStore(await readJarCookie("accounts_store"));
}

async function readAccountDirFromJar(): Promise<AccountDirEntry[]> {
  return parseAccountDir(await readJarCookie("accounts_dir"));
}

async function writeAccountStoreToJar(
  store: AccountStore,
  dir: AccountDirEntry[],
): Promise<void> {
  for (const spec of buildAccountStoreCookies(cfg.appUrl, store, dir)) {
    await targetSession().cookies.set(spec);
  }
}

type RefreshOutcome = "refreshed" | "signed-out" | "failed";

let sessionRefreshInFlight: Promise<RefreshOutcome> | null = null;

type RendererRefreshResult =
  | { kind: "ok"; tokens: Pick<DesktopSession, "accessToken" | "refreshToken" | "user"> }
  | { kind: "unauthenticated" }
  | { kind: "transient" };
let bundledRefreshInFlight: Promise<RendererRefreshResult> | null = null;

/** The IPC caller can request only its current deployment, never supply credentials. */
function trustedTokenSender(event: IpcMainInvokeEvent): boolean {
  return !event.sender.isDestroyed() && event.senderFrame === event.sender.mainFrame &&
    [mainWindow, desktopChatWindow].some((win) => win && !win.isDestroyed() &&
      win.webContents.id === event.sender.id && isAppPage(win));
}

async function refreshBundledTokens(event: IpcMainInvokeEvent): Promise<RendererRefreshResult> {
  if (changingTarget || selectingAccount || removingAccount || !trustedTokenSender(event)) return { kind: "transient" };
  const expectedConfig = cfg;
  const expectedCredential = credentialGeneration;
  const valid = () => cfg === expectedConfig && credentialGeneration === expectedCredential && trustedTokenSender(event);
  if (!bundledRefreshInFlight) {
    const run = targetOperations.run(async (): Promise<RendererRefreshResult> => {
      const stored = readStoredTokens();
      if (!stored) return { kind: "unauthenticated" };
      try {
        const result = await refreshSessionForTarget(accountTarget(), stored.refreshToken);
        // A sign-out or another credential mutation during the request wins.
        // A still-live renderer alone is not proof this account remains selected.
        const current = readStoredTokens();
        if (!valid() || current?.refreshToken !== stored.refreshToken || current.user?.id !== stored.user?.id) return { kind: "transient" };
        if (!result) { clearStoredTokens(); return { kind: "unauthenticated" }; }
        if (!persistSession(result, stored)) return { kind: "transient" };
        const persisted = readStoredTokens();
        if (!persisted) return { kind: "transient" };
        return { kind: "ok", tokens: { accessToken: persisted.accessToken, refreshToken: persisted.refreshToken, user: persisted.user } };
      } catch (error) {
        console.warn("Desktop token refresh failed (will retry):", error);
        return { kind: "transient" };
      }
    });
    bundledRefreshInFlight = run;
    void run.finally(() => { if (bundledRefreshInFlight === run) bundledRefreshInFlight = null; });
  }
  const result = await bundledRefreshInFlight;
  if (result.kind === "unauthenticated" && cfg === expectedConfig && trustedTokenSender(event) && !readStoredTokens()) return result;
  return valid() ? result : { kind: "transient" };
}


/**
 * Rotate the JWT pair against the API and rewrite the jar cookies.
 * Single-flight: concurrent callers (tick / wake / bounce interception) share
 * one refresh. Outcomes: `refreshed` (cookies rewritten), `signed-out` (no
 * refresh token, or the backend rejected it — jar cleared), `failed`
 * (transient error — session kept for a later retry).
 */
function refreshSessionInPlace(): Promise<RefreshOutcome> {
  if (removingAccount) return Promise.resolve("failed");
  return targetOperations.run(async () => {
    if (sessionRefreshInFlight) return sessionRefreshInFlight;
    const run = (async (): Promise<RefreshOutcome> => {
      const refreshToken = await readJarCookie("refresh_token");
      if (!refreshToken) { embeddedBrowser.dispose(); return "signed-out"; }
      let result: DesktopSession | null;
      try {
        if (cfg.target === "local") {
          let health = await probeLocalBrain(cfg.apiUrl);
          if (
            health.kind === "authentication-required" &&
            mainWindow &&
            !mainWindow.isDestroyed() &&
            mainWindow.host.isVisible()
          ) {
            health = await probeWithGatewayAuthentication(
              healthUrl(cfg.apiUrl),
              () => probeLocalBrain(cfg.apiUrl),
            );
          }
          if (health.kind !== "ready") return "failed";
        }
        result = await refreshSessionForTarget(accountTarget(), refreshToken);
      } catch (err) {
        console.warn("Session refresh failed (will retry):", err);
        return "failed";
      }
      if (!result) {
        // The refresh token itself is dead (revoked or >30d idle) — a real sign-out.
        browserIdentityChanging = true;
        embeddedBrowser.dispose();
        try {
          for (const name of AUTH_COOKIE_NAMES) {
            await targetSession().cookies.remove(cfg.appUrl, name);
          }
        } finally { browserIdentityChanging = false; }
        notifyNativeSessionCleared("expired");
        return "signed-out";
      }
      // The refresh response carries no `plan`, so keep the display-only `user`
      // cookie's current value — only its expiry slides with the new window.
      const existingUser = await readJarCookie("user");
      for (const spec of buildSessionCookies(cfg.appUrl, result)) {
        const value = spec.name === "user" && existingUser ? existingUser : spec.value;
        await targetSession().cookies.set({ ...spec, value });
      }
      // R1 — if this jar holds a saved-account store, keep the active account's
      // stored refresh token in sync with the rotation above so a later
      // switch-back doesn't rely on a token rotated out from under it. No-ops for
      // single-account sessions (no store). Mirrors the web's `rotateActiveAccount`.
      const activeUser = parseUserCookieValue(existingUser);
      if (activeUser) {
        const synced = rotateActiveInStore(
          await readAccountStoreFromJar(),
          await readAccountDirFromJar(),
          { account: activeUser, refreshToken: result.refreshToken },
        );
        if (synced) await writeAccountStoreToJar(synced.store, synced.dir);
      }
      return "refreshed";
    })();
    sessionRefreshInFlight = run;
    void run.finally(() => {
      sessionRefreshInFlight = null;
    });
    return run;

  });
}

/**
 * Complete an intercepted refresh bounce: refresh shell-side, then load the
 * bounce's validated `next`. A dead credential reaches sign-in; a transient
 * failure preserves an already-loaded trusted page, or shows the offline
 * landing when there was no page to preserve.
 */
async function resumeAfterRefresh(
  nextUrl: string,
  opts: { preserveLoadedContent?: boolean } = {},
): Promise<void> {
  return targetOperations.run(async () => {
    const outcome = await refreshSessionInPlace();
    if (outcome === "refreshed") {
      try {
        await ensureWindow().webContents.loadURL(nextUrl);
      } catch (err) {
        console.warn("Post-refresh resume load failed:", err); // did-fail-load shows the landing
      }
      return;
    }
    if (outcome === "failed") {
      // Transient (offline / 5xx) — the refresh token is still valid. When the
      // intercepted navigation was cancelled over a trusted app document, leave
      // it visible so its cached brain remains available; a later tick retries.
      // Cold/blank loads still get the explicit offline landing + auto-retry.
      const win = ensureWindow();
      if (!opts.preserveLoadedContent || !currentTrustedAppUrl(win)) showOffline(win);
      return;
    }
    // "signed-out" — the refresh token is dead. A local target re-mints instead
    // of prompting: reloading the app bounces to /login, which decideLoginAction
    // turns into a fresh local-owner session (a local brain has no sign-in).
    if (cfg.targetAuth === "local-session") {
      void loadApp(ensureWindow());
      return;
    }
    promptSignIn();

  });
}

/**
 * Keep the thin shell's session alive across access-token expiries.
 *
 * The returned promise is the launch tick. Startup awaits it before the first
 * app navigation so the renderer cannot issue a mutation with an expired token
 * while a healthy refresh is still rotating the cookie jar.
 */
function startSessionKeepalive(): Promise<void> {
  if (cfg.bundled) return Promise.resolve(); // renderer owns Bearer-token refresh
  const tick = async (): Promise<void> => {
    if (changingTarget) return;
    return targetOperations.run(async () => {
    try {
      if (!(await readJarCookie("refresh_token"))) return; // signed out — nothing to keep alive
      const accessToken = await readJarCookie("access_token");
      if (!shouldRefreshSession(accessToken, Math.floor(Date.now() / 1000))) return;
      const outcome = await refreshSessionInPlace();
      if (outcome === "signed-out" && mainWindow && !mainWindow.isDestroyed()) {
        // Quietly swap to the landing — a background tick must not steal focus
        // (and must not conjure a window when the app is tray-resident). A
        // local target reloads the app instead: its /login bounce re-mints the
        // local-owner session (see mintLocalSession).
        if (cfg.targetAuth === "local-session") void loadApp(mainWindow);
        else if (!sessionGuardRenderers.has(mainWindow.webContents.id)) void loadApp(mainWindow, { accountEntry: "signed-out" });
      }
    } catch (err) {
      console.warn("Session keep-alive tick failed:", err);
    }
    });
  };
  setInterval(() => void tick(), SESSION_REFRESH_CHECK_INTERVAL_MS);
  // Timers don't run during sleep, so a wake can land past the token's exp.
  powerMonitor.on("resume", () => void tick());
  // Heal a stale session at launch before exposing an interactive renderer.
  return tick();
}

// ── Auto-update (shell binary) ─────────────────────────────────
//
// The bundled product renderer and native shell update together through a
// signed desktop release. electron-updater reads the packaged
// `app-update.yml` (electron-builder writes it from the `publish:` block),
// resolves the latest `use-brian/use-brian` GitHub release, compares its
// `latest-mac.yml` / `latest.yml` feed against the running version, downloads
// in the background, and installs on quit (`autoInstallOnAppQuit`) or on the
// explicit "Restart to Update" click. Every decision (gate / state / labels /
// cadence) lives in the pure `auto-update.ts`; this is only the event wiring
// plus the menu + tray rebuild. Spec: docs/architecture/features/app-desktop.md
// → "Auto-update".

let updateState: UpdateState = INITIAL_UPDATE_STATE;
/** True once startAutoUpdate passed the gate — gates the menu/tray item. */
let autoUpdateActive = false;
/** Whether the in-flight check came from the menu item (gates result dialogs). */
let manualCheckInFlight = false;
/** Wall-clock of the last check start, for the app-open throttle. */
let lastUpdateCheckAt: number | null = null;
/** A dock live recording is latched; auto-install must never cut it. */
let recordingActive = false;

/** The update menu/tray item state, or null to omit it (gate disabled). */
function updateMenuItem(): { label: string; enabled: boolean } | null {
  if (!autoUpdateActive) return null;
  const d = describeUpdateState(updateState);
  return { label: d.label, enabled: d.enabled };
}

function dispatchUpdateEvent(event: UpdateEvent): void {
  updateState = reduceUpdateState(updateState, event);
  refreshAppMenu();
  refreshTrayMenu();
  publishUpdateStatus();
}

/** Push the footer chip state to the app windows (main + dedicated chat). */
function publishUpdateStatus(): void {
  const status = autoUpdateActive ? rendererUpdateStatus(updateState) : null;
  for (const win of [mainWindow, desktopChatWindow]) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send("Use Brian:update-status", status);
    }
  }
}

/** Apply the staged update now (relaunches into the new version). */
function installStagedUpdate(): void {
  if (updateState.phase !== "ready") return;
  // Quit from outside any click/IPC callback. quitAndInstall tears the app
  // down itself; the tray-resident `window-all-closed` no-op does not block it.
  setImmediate(() => autoUpdater.quitAndInstall(true, true));
}

/** An "app opened" signal (launch, activate, focus, wake): check, throttled. */
function checkForUpdatesOnOpen(): void {
  if (!autoUpdateActive) return;
  if (shouldCheckOnOpen(updateState, lastUpdateCheckAt, Date.now())) void checkForUpdates();
}

function appWindowVisible(): boolean {
  return [mainWindow, desktopChatWindow].some(
    (win) => !!win && !win.isDestroyed() && nativeWindow(win).isVisible() && !nativeWindow(win).isMinimized(),
  );
}

/** The single update item's click: check from idle/error, restart when ready. */
function handleUpdateMenuClick(): void {
  const { action } = describeUpdateState(updateState);
  if (action === "restart") {
    installStagedUpdate();
  } else if (action === "check") {
    manualCheckInFlight = true;
    void checkForUpdates();
  }
}

async function checkForUpdates(): Promise<void> {
  lastUpdateCheckAt = Date.now();
  try {
    await autoUpdater.checkForUpdates();
  } catch (err) {
    // The 'error' listener owns state + dialogs; this catch only prevents an
    // unhandled rejection (the promise rejects on the same failures).
    console.warn("Update check failed:", err);
  }
}

function startAutoUpdate(): void {
  // Registered regardless of the gate: a disabled updater answers null.
  ipcMain.handle("Use Brian:get-update-status", (event) =>
    trustedTokenSender(event) && autoUpdateActive ? rendererUpdateStatus(updateState) : null,
  );
  ipcMain.on("Use Brian:install-update", (event) => {
    if (event.senderFrame !== event.sender.mainFrame || !isCurrentAccountSender(event.sender.id)) return;
    installStagedUpdate();
  });
  const gate = shouldEnableAutoUpdate({ isPackaged: app.isPackaged, autoUpdate: cfg.autoUpdate });
  if (!gate.enabled) {
    console.log(`Auto-update off: ${gate.reason}`);
    return;
  }
  autoUpdateActive = true;
  // Download in the background as soon as a check finds a release, and apply on
  // the next quit even if the user never clicks "Restart to Update".
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("checking-for-update", () => dispatchUpdateEvent({ kind: "checking" }));
  autoUpdater.on("update-available", (info) =>
    dispatchUpdateEvent({ kind: "available", version: info.version }),
  );
  autoUpdater.on("update-not-available", () => {
    dispatchUpdateEvent({ kind: "not-available" });
    if (manualCheckInFlight) {
      manualCheckInFlight = false;
      void dialog.showMessageBox({
        type: "info",
        message: "You're up to date",
        detail: `Use Brian v${app.getVersion()} is the latest version.`,
      });
    }
  });
  autoUpdater.on("download-progress", (progress) =>
    dispatchUpdateEvent({ kind: "progress", percent: progress.percent }),
  );
  autoUpdater.on("update-downloaded", (info) => {
    const alreadyReady = updateState.phase === "ready" && updateState.version === info.version;
    manualCheckInFlight = false;
    dispatchUpdateEvent({ kind: "downloaded", version: info.version });
    // One passive nudge per downloaded version; the menu + tray carry the
    // affordance after that. Never force a restart — install-on-quit covers
    // the user who ignores it.
    if (!alreadyReady && Notification.isSupported()) {
      new Notification({
        title: "Update ready",
        body: `Restart Use Brian to finish updating to v${info.version}.`,
      }).show();
    }
  });
  autoUpdater.on("error", (err) => {
    dispatchUpdateEvent({ kind: "error", message: err.message });
    if (manualCheckInFlight) {
      manualCheckInFlight = false;
      dialog.showErrorBox("Update check failed", err.message);
    }
  });

  // Check shortly after launch, again whenever the user opens the app (activate,
  // window focus, wake from sleep; throttled), and hourly while it stays
  // resident. `shouldCheckInState` skips only while electron-updater is busy:
  // a staged update still checks, so a newer release supersedes it instead of
  // waiting for a restart into the stale one.
  setTimeout(() => void checkForUpdates(), UPDATE_INITIAL_CHECK_DELAY_MS);
  setInterval(() => {
    if (shouldCheckInState(updateState)) void checkForUpdates();
  }, UPDATE_CHECK_INTERVAL_MS);
  app.on("activate", checkForUpdatesOnOpen);
  app.on("browser-window-focus", checkForUpdatesOnOpen);
  powerMonitor.on("resume", checkForUpdatesOnOpen);

  // Auto-install: apply a staged update by itself once nobody is using the app
  // (no visible window, no live recording, machine idle). An active user gets
  // the footer button + menu item instead, and install-on-quit covers the rest.
  setInterval(() => {
    if (
      shouldAutoInstall({
        state: updateState,
        windowVisible: appWindowVisible(),
        recording: recordingActive,
        systemIdleSeconds: powerMonitor.getSystemIdleTime(),
      })
    ) {
      console.log("Auto-installing staged update (app idle)");
      installStagedUpdate();
    }
  }, UPDATE_AUTO_INSTALL_PROBE_MS);
}

// ── Deep links + auth callback ─────────────────────────────────

function handleIncomingUrl(rawUrl: string): void {
  if (changingTarget) { pendingUrl = rawUrl; return; }
  if (rawUrl === `${cfg.protocolScheme}://firefox-control`) {
    void startFirefoxForControl();
    return;
  }
  const useBrianPrompt = parseUseBrianDeepLink(rawUrl, cfg.protocolScheme);
  if (useBrianPrompt) {
    pendingUseBrianPrompt = useBrianPrompt;
    switch (nativeUseBrianTarget(keepBrianAwake, lastWorkspaceId)) {
      case "nearby":
        pendingNearbyUseBrian = false;
        messageBrian({ forceOpen: true, useBrian: true });
        break;
      case "nearby-pending":
        pendingNearbyUseBrian = true;
        break;
      case "main":
        useBrianInMainWindow();
        break;
    }
    return;
  }
  const auth = parseAuthCallback(rawUrl, cfg.protocolScheme);
  if (auth) {
    if (auth.kind === "code") void completeSignIn(auth.code);
    else dialog.showErrorBox("Sign-in failed", `The sign-in could not complete (${auth.error}).`);
    return;
  }
  const navigation = parseNavigationDeepLink(rawUrl, cfg);
  if (navigation?.kind === "deployment-destination") {
    linkNavigation.open(navigation.destination);
    focusWindow(ensureWindow());
    return;
  }
  const target = navigation?.kind === "active-target-url" ? navigation.url : null;
  if (target) {
    // The record deep link needs the macOS mic consent BEFORE the page's
    // getUserMedia — same as summonAndRecord.
    if (process.platform === "darwin" && target === recordTargetUrl(cfg.appUrl)) {
      void systemPreferences.askForMediaAccess("microphone").catch(() => {});
    }
    const win = ensureWindow();
    focusWindow(win);
    if (cfg.bundled) {
      if (target === quickCaptureUrl(cfg.appUrl)) {
        void loadApp(win, { capture: true });
      } else if (target === recordTargetUrl(cfg.appUrl)) {
        void loadApp(win, { record: true });
      } else {
        const url = new URL(target);
        void loadApp(win, { route: `${url.pathname}${url.search}${url.hash}` });
      }
    } else {
      void win.webContents.loadURL(target);
    }
  }
}

/** Pull the first `usebrian://` argument out of a process argv (relaunch). */
function appUrlFromArgv(argv: readonly string[]): string | null {
  return argv.find((arg) => arg.startsWith(`${cfg.protocolScheme}://`)) ?? null;
}

// ── Menus + tray ───────────────────────────────────────────────

/**
 * One-click uninstall (menu → here). Confirm, then hand teardown to a detached
 * script (uninstall.ts builds it) and quit: the script waits for this process
 * to exit before removing the local traces and trashing the bundle, because a
 * running app can't delete itself cleanly. Data traces cover both brand
 * generations; account/workspace data is server-side and untouched.
 */
async function confirmAndUninstall(): Promise<void> {
  const bundlePath = resolveBundlePath(app.getPath("exe"));
  const { response } = await dialog.showMessageBox({
    type: "warning",
    message: `Uninstall ${app.name}?`,
    detail:
      "This removes the app and its local data from this Mac. " +
      "Your account and workspace are stored in the cloud and are not affected. " +
      "You can keep using Use Brian in the browser, or reinstall any time.",
    buttons: ["Uninstall", "Cancel"],
    defaultId: 1,
    cancelId: 1,
  });
  if (response !== 0) return;

  // Best-effort: stop launching at login before the app disappears.
  try {
    app.setLoginItemSettings({ openAtLogin: false });
  } catch {
    /* not fatal — the login item dies with the bundle anyway */
  }
  const script = buildUninstallScript({
    pid: process.pid,
    paths: collectUninstallPaths(homedir()),
    bundlePath,
  });
  spawn("/bin/sh", ["-c", script], { detached: true, stdio: "ignore" }).unref();
  app.quit();
}

async function startFirefoxForControl(): Promise<void> {
  const candidates = firefoxExecutableCandidates(process.platform, process.env, homedir());
  const executable = await findFirefoxExecutable(candidates);
  const profilesRoots = firefoxProfilesRoots(process.platform, process.env, homedir());
  if (!executable || profilesRoots.length === 0) {
    await dialog.showMessageBox({
      type: "error",
      message: "Firefox was not found",
      detail: "Install Firefox in its standard location, then try again.",
      buttons: ["OK"],
    });
    return;
  }
  const { response } = await dialog.showMessageBox({
    type: "info",
    message: "Start Firefox for My Browser?",
    detail:
      "Quit Firefox completely before continuing. Use Brian will reopen your normal Firefox profile with a loopback-only browser-control endpoint for this launch.",
    buttons: ["Start Firefox", "Cancel"],
    defaultId: 0,
    cancelId: 1,
  });
  if (response !== 0) return;
  const startedAt = Date.now() - 1_000;
  launchFirefoxForControl(executable);
  const endpoint = await waitForFirefoxRemoteEndpoint(profilesRoots, { afterMs: startedAt });
  if (!endpoint) {
    await dialog.showMessageBox({
      type: "warning",
      message: "Firefox browser control did not start",
      detail:
        "Firefox may still have been running. Quit every Firefox window, wait a moment, then choose Start Firefox for My Browser again.",
      buttons: ["OK"],
    });
  }
}

/**
 * (Re)build + install the application menu. Called at startup and again on
 * every update-state change, so the update item's label tracks the state
 * (Electron menus are immutable once built — rebuild is the supported path).
 */
function refreshAppMenu(): void {
  Menu.setApplicationMenu(
    buildAppMenu({
      onQuickCapture: summonAndCapture,
      onRecord: summonAndRecord,
      onSignIn: startSignIn,
      onSignOut: () => void signOut(),
      onUpdate: handleUpdateMenuClick,
      onSwitchTarget: () => void switchTargetFromMenu(),
      onUninstall: () => void confirmAndUninstall(),
      onStartFirefoxControl: () => void startFirefoxForControl(),
      onToggleKeepAwake: toggleKeepBrianAwake,
      isDev,
      update: updateMenuItem(),
      target: { kind: cfg.target, label: cfg.targetLabel, auth: cfg.targetAuth },
      // Packaged macOS only: Windows has the NSIS uninstaller; a dev run has
      // no bundle (and its exe lives in node_modules/electron).
      uninstall: process.platform === "darwin" && app.isPackaged,
      keepBrianAwake,
    }),
  );
}

/**
 * The tray context menu (rebuilt on update-state changes). The tray carries the
 * update item too because on Windows the menu bar lives in the window frame —
 * with the window closed (tray-resident), the tray is the only affordance left.
 */
function buildTrayMenu(): Menu {
  const update = updateMenuItem();
  const template: MenuItemConstructorOptions[] = [
    { label: "Open Use Brian", click: () => focusWindow(ensureWindow()) },
    { label: "Quick Capture", click: () => summonAndCapture() },
    { label: "Start Recording", click: () => summonAndRecord() },
    {
      label: "Keep Brian Nearby",
      type: "checkbox",
      checked: keepBrianAwake,
      click: () => toggleKeepBrianAwake(),
    },
    { label: "Start Firefox for My Browser…", click: () => void startFirefoxForControl() },
  ];
  // Local-owner deployments mint automatically; self-host PKCE still exposes
  // the standard sign-in controls.
  if (cfg.targetAuth === "pkce") {
    template.push(
      { type: "separator" },
      { label: "Sign In", click: () => startSignIn() },
      { label: "Sign Out", click: () => void signOut() },
    );
  }
  // The active-target indicator + switch (§2.1 toggle, §2.3 visible indicator).
  template.push(
    { type: "separator" },
    { label: `Target: ${cfg.targetLabel}`, enabled: false },
    {
      label: cfg.target === "cloud" ? "Switch to Local Brain…" : "Switch to Use Brian Cloud",
      click: () => void switchTargetFromMenu(),
    },
  );
  if (update) {
    template.push(
      { type: "separator" },
      { label: update.label, enabled: update.enabled, click: () => handleUpdateMenuClick() },
    );
  }
  template.push({ type: "separator" }, { role: "quit" });
  return Menu.buildFromTemplate(template);
}

function refreshTrayMenu(): void {
  if (tray) {
    tray.setContextMenu(buildTrayMenu());
    tray.setToolTip(cfg.target === "local" ? `${app.name} · ${cfg.targetLabel}` : app.name);
  }
}

function createTray(): Tray {
  // macOS wants a monochrome *template* image (the OS tints it for the light/dark
  // menu bar); Windows/Linux want a full-color icon, sized down for the notification
  // area. Fall back to an empty image so the tray never crashes when the asset is
  // absent during early development.
  const isMac = process.platform === "darwin";
  const iconPath = isMac
    ? join(__dirname, "tray", "trayTemplate.png")
    : join(__dirname, "tray", "icon.png");
  let icon = existsSync(iconPath)
    ? nativeImage.createFromPath(iconPath)
    : nativeImage.createEmpty();
  if (isMac) {
    if (!icon.isEmpty()) icon.setTemplateImage(true);
  } else if (!icon.isEmpty()) {
    icon = icon.resize({ width: 16, height: 16 });
  }

  const t = new Tray(icon);
  t.setToolTip(cfg.target === "local" ? `${app.name} · ${cfg.targetLabel}` : app.name);
  t.setContextMenu(buildTrayMenu());
  t.on("click", () => focusWindow(ensureWindow()));
  return t;
}

// ── Lifecycle ──────────────────────────────────────────────────

// Windows: claim the installer shortcuts' AppUserModelID before any window
// exists, so the taskbar groups this process with its own pin however it was
// launched (only a launch through the shortcut inherits the id on its own).
const appUserModelId = windowsAppUserModelId(process.platform, app.isPackaged);
if (appUserModelId) app.setAppUserModelId(appUserModelId);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  pendingUrl = appUrlFromArgv(process.argv);
  app.on("second-instance", (_event, argv) => {
    const url = appUrlFromArgv(argv);
    if (url) {
      handleIncomingUrl(url);
      return;
    }
    if (!changingTarget) focusWindow(ensureWindow());
  });

  // macOS delivers deep links + the auth callback via open-url; before the
  // window exists, stash it and replay once ready.
  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (app.isReady()) handleIncomingUrl(url);
    else pendingUrl = url;
  });

  // The main app account view's button asks the main process to start the flow.
  ipcMain.on("Use Brian:show-accounts", (event) => {
    if (!changingTarget && isCurrentAccountSender(event.sender.id) && event.senderFrame === event.sender.mainFrame) promptSignIn();
  });
  ipcMain.handle("Use Brian:get-sign-in-state", (event) => isCurrentAccountSender(event.sender.id) && event.senderFrame === event.sender.mainFrame ? signInState : { phase: "idle" });
  ipcMain.on("Use Brian:cancel-sign-in", (event) => {
    if (isCurrentAccountSender(event.sender.id) && event.senderFrame === event.sender.mainFrame) cancelSignIn();
  });
  ipcMain.on("Use Brian:reopen-sign-in", (event) => {
    if (!isCurrentAccountSender(event.sender.id) || event.senderFrame !== event.sender.mainFrame) return;
    if (signInState.phase === "browser" && authStartUrl) openSignInBrowser(authStartUrl);
    else startSignIn(authLastOptions);
  });
  ipcMain.on("Use Brian:sign-in", (event, options?: { userId?: unknown }) => {
    if (!changingTarget && isCurrentAccountSender(event.sender.id) && event.senderFrame === event.sender.mainFrame) {
      const userId = typeof options?.userId === "string" && options.userId.length <= 128 ? options.userId : undefined;
      startSignIn({ userId });
    }
  });
  // macOS does not install an app-owned Siri phrase automatically. Settings
  // opens the fixed Apple-signed shortcut template bundled with this app; only
  // the trusted main renderer may invoke it, and Shortcuts owns confirmation.
  ipcMain.handle("Use Brian:open-siri-setup", async (event) => {
    if (
      process.platform !== "darwin" ||
      !mainWindow ||
      mainWindow.isDestroyed() ||
      event.sender.id !== mainWindow.webContents.id
    ) {
      return false;
    }
    try {
      const templatePath = siriShortcutTemplatePath();
      if (!existsSync(templatePath)) {
        console.warn("Could not find the bundled Use Brian shortcut template.");
        return false;
      }
      const errorMessage = await shell.openPath(templatePath);
      if (errorMessage) {
        console.warn(
          "Could not open the Use Brian shortcut template:",
          errorMessage,
        );
        return false;
      }
      return true;
    } catch (err) {
      console.warn("Could not open Shortcuts for Siri setup:", err);
      return false;
    }
  });
  ipcMain.on("Use Brian:message-brian", (event) => {
    if (
      brianPetWindow &&
      !brianPetWindow.isDestroyed() &&
      event.sender.id === brianPetWindow.webContents.id
    ) {
      messageBrian();
    }
  });
  ipcMain.on("Use Brian:companion-drag", (event, raw: unknown) => {
    if (
      !brianPetWindow ||
      brianPetWindow.isDestroyed() ||
      event.sender.id !== brianPetWindow.webContents.id ||
      !raw ||
      typeof raw !== "object"
    ) {
      return;
    }
    const input = raw as {
      phase?: unknown;
      screenX?: unknown;
      screenY?: unknown;
      moved?: unknown;
    };
    if (input.phase === "end") {
      if (input.moved === true) persistBrianPetPosition();
      brianPetDragOffset = null;
      return;
    }
    if (
      (input.phase !== "start" && input.phase !== "move") ||
      typeof input.screenX !== "number" ||
      typeof input.screenY !== "number" ||
      !Number.isFinite(input.screenX) ||
      !Number.isFinite(input.screenY)
    ) {
      return;
    }
    if (input.phase === "start") {
      const bounds = brianPetWindow.getBounds();
      brianPetDragOffset = {
        x: input.screenX - bounds.x,
        y: input.screenY - bounds.y,
      };
      return;
    }
    moveBrianPet(input.screenX, input.screenY);
  });
  ipcMain.on("Use Brian:companion-state", (event, rawState: unknown) => {
    if (
      !desktopChatWindow ||
      desktopChatWindow.isDestroyed() ||
      event.sender.id !== desktopChatWindow.webContents.id
    ) {
      return;
    }
    const state = parseCompanionState(rawState);
    if (state) publishCompanionState(state);
  });
  ipcMain.on("Use Brian:take-use-brian-prompt", (event) => {
    const trustedSender =
      (!!mainWindow &&
        !mainWindow.isDestroyed() &&
        event.sender.id === mainWindow.webContents.id) ||
      (!!desktopChatWindow &&
        !desktopChatWindow.isDestroyed() &&
        event.sender.id === desktopChatWindow.webContents.id);
    event.returnValue = trustedSender ? pendingUseBrianPrompt : null;
    if (trustedSender) pendingUseBrianPrompt = null;
  });
  ipcMain.on("Use Brian:get-brian-nearby-state", (event) => {
    event.returnValue =
      !!mainWindow &&
      !mainWindow.isDestroyed() &&
      event.sender.id === mainWindow.webContents.id &&
      keepBrianAwake;
  });
  ipcMain.on(
    "Use Brian:set-companion-context",
    (event, workspaceId: unknown, assistantId: unknown) => {
      if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        event.sender.id !== mainWindow.webContents.id ||
        typeof workspaceId !== "string" ||
        typeof assistantId !== "string" ||
        !workspaceId ||
        !assistantId
      ) {
        return;
      }
      const changed = workspaceId !== lastWorkspaceId || assistantId !== lastAssistantId;
      lastWorkspaceId = workspaceId;
      lastAssistantId = assistantId;
      if (
        pendingNearbyUseBrian &&
        keepBrianAwake &&
        pendingUseBrianPrompt !== null
      ) {
        pendingNearbyUseBrian = false;
        if (changed && desktopChatWindow && !desktopChatWindow.isDestroyed()) {
          positionDesktopChat();
          desktopChatWindow.show();
          desktopChatWindow.focus();
          const chat = desktopChatWindow;
          loadDesktopChat(chat, desktopChatRoute(workspaceId, assistantId), () => {
            if (desktopChatWindow === chat && !chat.isDestroyed()) notifyUseBrian(chat);
          });
          return;
        }
        messageBrian({ forceOpen: true, useBrian: true });
        return;
      }
      if (changed && desktopChatWindow && !desktopChatWindow.isDestroyed()) {
        loadDesktopChat(desktopChatWindow, desktopChatRoute(workspaceId, assistantId));
      }
    },
  );
  // Dock live recording: show/close the floating overlay with the capture.
  ipcMain.on("Use Brian:recording-state", (_event, on: unknown) => {
    recordingActive = on === true;
    if (on === true) showRecorderOverlay();
    else destroyRecorderOverlay();
  });

  // Screen-capture source picker: the renderer lists shareable windows and
  // points the NEXT display-media grant at the picked one (null reverts to
  // the primary-display default). The bounded thumbnail is a static chooser
  // snapshot, not a live capture stream.
  ipcMain.handle("Use Brian:list-capture-sources", async (_event, kind: unknown) => {
    const type = kind === "screen" ? "screen" : "window";
    const sources = await desktopCapturer.getSources({
      types: [type],
      thumbnailSize: { width: 320, height: 180 },
      fetchWindowIcons: false,
    });
    return sources
      .filter((source) => source.name.trim().length > 0)
      .map(captureSourceSnapshot);
  });
  ipcMain.handle("Use Brian:prepare-display-capture", (event, value: unknown) => {
    const frame = event.senderFrame;
    if (changingTarget || !frame || frame !== event.sender.mainFrame ||
        !isCurrentAccountSender(event.sender.id) ||
        !isTrustedCaptureOrigin(frame.url, cfg.appOrigin, bundledAvailable())) {
      throw new Error("Capture preparation is unavailable for this frame");
    }
    capturePreparations.prepare(event.sender.id, frame, parseDisplayCaptureIntent(value));
  });
  ipcMain.on("Use Brian:set-capture-source", (_event, id: unknown) => {
    requestedCaptureSourceId = typeof id === "string" && id.length > 0 ? id : null;
  });

  // The offline landing's "Retry" button asks the shell to reload the app now
  // (the watcher already auto-retries every few seconds; this is the manual
  // path). Stops the watcher first so the manual load isn't double-fired.
  ipcMain.on("Use Brian:retry-load", () => void retryLoad(ensureWindow()));

  // The web logout UI (workspace switcher / settings) asks the shell to sign
  // out in place. Registered in EVERY mode (unlike the bundled token bridge):
  // the thin shell clears its own cookie jar here, which the web UI cannot do
  // for itself without bouncing to the primary's external logout (→ system
  // browser → logs out the *web* session, not this app). See `signOut()`.
  ipcMain.on("Use Brian:sign-out", (event) => {
    if (!changingTarget && isCurrentAccountSender(event.sender.id)) void signOut();
  });

  // Multi-account. The web switcher's "Add another account" / account-switch
  // rows route through the shell in Electron: the primary (where the web's
  // shared `.usebrian.ai` account cookies live) is an external origin the
  // host-only jar can't reach, so the shell owns its own saved-account store.
  // Registered in every mode like sign-in/out; bundled mode (Bearer tokens, not
  // cookies) uses the encrypted deployment account directory.
  ipcMain.on("Use Brian:add-account", (event) => {
    if (changingTarget || !isCurrentAccountSender(event.sender.id)) return;
    if (cfg.target === "local") void useCloud().then((ok) => { if (ok) startSignIn({ addAccount: true }); });
    else startSignIn({ addAccount: true });
  });
  // Connector OAuth (Google / Notion): the connectors page hands us the provider
  // authorize URL; we drive the loopback flow (see startConnectorConnect).
  ipcMain.on("Use Brian:connect-connector", (event, req: unknown) => {
    if (changingTarget || browserIdentityChanging || selectingAccount || !trustedTokenSender(event)) return;
    void targetOperations.run(() => startConnectorConnect(req)).catch(() => {
      dialog.showErrorBox("Connection failed", "Could not start the connection. Please try again.");
    });
  });
  ipcMain.handle("Use Brian:switch-account", (event, accountId: unknown): Promise<SwitchResult> =>
    !changingTarget && isCurrentAccountSender(event.sender.id) && typeof accountId === "string"
      ? switchAccount(accountId)
      : Promise.resolve({ ok: false, error: "switch" }),
  );

  // Dual target (§2.2). `run-local` probes the paired API of the requested
  // (or default) local address; on success it replies, then persists the
  // selected account window in this running app. `use-cloud` switches back,
  // keeping the local address remembered for the return trip.
  ipcMain.handle("Use Brian:run-local", async (event, rawUrl: unknown) => {
    if (!isCurrentAccountSender(event.sender.id) || event.senderFrame !== event.sender.mainFrame || changingTarget || selectingAccount || connectingDeployment || removingAccount || recorderOverlay) return { ok: false, error: "switch" };
    connectingDeployment = true;
    const originalConfig = cfg;
    const originalUrl = event.sender.getURL();
    const currentSender = () => cfg === originalConfig && !event.sender.isDestroyed() && event.sender.getURL() === originalUrl &&
      event.senderFrame === event.sender.mainFrame && isCurrentAccountSender(event.sender.id);
    try {
      const input = typeof rawUrl === "string" && rawUrl.trim() ? rawUrl : DEFAULT_LOCAL_APP_URL;
      const notifyAccess = (state: "checking" | "browser" | "approved"): void => {
        if (!event.sender.isDestroyed()) event.sender.send("Use Brian:access-auth-state", state);
      };
      notifyAccess("checking");
      // The dev env override outranks the persisted record (§2.1 precedence),
      // so a switch would persist but never survive the relaunch — refuse with
      // an explanation instead of silently reopening in the same place.
      if (cfg.envTargetOverride) return { ok: false, error: "env-override", url: input };
      // Normalize first (cheap reject on a bad URL), then ask the deployment
      // where its own API lives before probing — a reverse-proxied self-host is
      // only reachable via its declaration, since derivation would guess `:4000`.
      const normalized = localTarget(input);
      if (!normalized) return { ok: false, error: "invalid-url", url: input };
      let grant = await usableAccessGrantFor(normalized.appUrl);
      let discovery = await fetchDeclaredApiUrl(normalized.appUrl, grant);
      if (discovery.kind === "legacy-access") {
        return {
          ok: false,
          error: "access-oauth-unavailable",
          url: normalized.appUrl,
        };
      }
      if (discovery.kind === "managed-oauth") {
        try {
          grant = await authorizeCloudflareAccess(
            normalized.appUrl,
            discovery.resourceMetadataUrl,
            notifyAccess,
          );
        } catch (err) {
          console.warn("Cloudflare Access authorization failed:", err);
          const error =
            err instanceof AccessOAuthError &&
            (err.code === "registration-failed" || err.code === "invalid-metadata")
              ? "access-oauth-misconfigured"
              : err instanceof AccessOAuthError && err.message.includes("OS keychain")
                ? "secure-storage-unavailable"
                : "access-auth-failed";
          return {
            ok: false,
            error,
            url: normalized.appUrl,
          };
        }
        discovery = await fetchDeclaredApiUrl(normalized.appUrl, grant);
        if (discovery.kind !== "configured") {
          return { ok: false, error: "access-auth-failed", url: normalized.appUrl };
        }
      }

      const declaredConfig = discovery.config;
      const declaredApiUrl = declaredConfig?.apiUrl ?? null;
      const target = localTarget(
        normalized.appUrl,
        declaredApiUrl,
        declaredConfig?.auth ?? "local-session",
        declaredConfig?.publicConfig,
      ) ?? normalized;
      pendingLocalGatewayUrl = target.appUrl;
      const validation = await validateLocalTarget({ ...target, kind: "local" }, grant).finally(() => {
        pendingLocalGatewayUrl = null;
      });
      if (validation.kind !== "ready") {
        return {
          ok: false,
          error: validation.kind === "cancelled" ? "gateway-auth" : "unreachable",
          url: target.appUrl,
        };
      }
      const resolvedDeclaredApiUrl = validation.value.apiUrl;
      const resolvedTarget = localTarget(
        target.appUrl,
        resolvedDeclaredApiUrl,
        validation.value.auth,
        validation.value.publicConfig,
      ) ?? target;
      if (!currentSender() || !(await targetOperations.idle())) return { ok: false, error: "switch", url: resolvedTarget.appUrl };
      if (resolvedTarget.auth === "pkce") {
        const destination: AccountTarget = { kind: "local", appUrl: resolvedTarget.appUrl,
          apiUrl: resolvedTarget.apiUrl, auth: resolvedTarget.auth, publicConfig: resolvedTarget.publicConfig };
        return startSignIn({ destination })
          ? { ok: true, url: destination.appUrl }
          : { ok: false, error: "switch", url: destination.appUrl };
      }
      let installSession: (() => Promise<void>) | undefined;
      if (resolvedTarget.auth === "local-session") {
        const destination: AccountTarget = { kind: "local", appUrl: resolvedTarget.appUrl,
          apiUrl: resolvedTarget.apiUrl, auth: resolvedTarget.auth, publicConfig: resolvedTarget.publicConfig };
        let ownerSession: DesktopSession | null;
        try {
          // Complete owner auth while the existing app/dialog is still visible.
          // A cancelled switch must not change the destination cookie session.
          ownerSession = await exchangeLocalSession(destination, undefined, true);
        } catch {
          return { ok: false, error: "auth", url: resolvedTarget.appUrl };
        }
        if (!currentSender()) return { ok: false, error: "switch", url: resolvedTarget.appUrl };
        const tokens = ownerSession && parseStoredTokens(serializeTokens(ownerSession, Date.now()));
        if (!tokens || !deploymentAccounts.put(destination, tokens, false)) {
          return { ok: false, error: "secure-storage-unavailable", url: resolvedTarget.appUrl };
        }
        installSession = async () => {
          if (!deploymentAccounts.put(destination, tokens)) throw new Error("Could not save the selected account");
          if (!cfg.bundled) for (const spec of buildSessionCookies(destination.appUrl, ownerSession!)) {
            await targetSession(destination).cookies.set(spec);
          }
        };
      }
      if (!currentSender()) return { ok: false, error: "switch", url: resolvedTarget.appUrl };
      const ok = await activateTarget("local", resolvedTarget.appUrl, resolvedDeclaredApiUrl, resolvedTarget.auth, installSession, validation.value.publicConfig);
      const pendingLink = linkNavigation.state();
      if (ok && pendingLink) linkNavigation.retry(pendingLink.requestId);
      return ok ? { ok: true, url: resolvedTarget.appUrl } : { ok: false, error: "switch", url: resolvedTarget.appUrl };
    } finally { connectingDeployment = false; }
  });
  ipcMain.on("Use Brian:use-cloud", (event) => {
    if (isCurrentAccountSender(event.sender.id)) void useCloud();
  });
  ipcMain.on("Use Brian:session-guard-ready", (event, ready: unknown) => {
    if (!isCurrentAccountSender(event.sender.id) || event.senderFrame !== event.sender.mainFrame) return;
    if (ready === true) sessionGuardRenderers.add(event.sender.id); else sessionGuardRenderers.delete(event.sender.id);
  });
  ipcMain.on("Use Brian:account-dialog-ready", (event, ready: unknown) => {
    if (!isCurrentAccountSender(event.sender.id) || event.senderFrame !== event.sender.mainFrame) return;
    if (ready === true) accountDialogRenderers.add(event.sender.id);
    else accountDialogRenderers.delete(event.sender.id);
  });
  ipcMain.on("Use Brian:choose-deployment", (event) => {
    if (isCurrentAccountSender(event.sender.id)) chooseOwnDeployment();
  });
  ipcMain.handle("Use Brian:list-accounts", (event) => isCurrentAccountSender(event.sender.id) ? listDeploymentAccounts() : { accounts: [], canSwitch: false });
  ipcMain.handle("Use Brian:select-account", (event, key: unknown) =>
    isCurrentAccountSender(event.sender.id) && typeof key === "string" ? selectDeploymentAccount(key) : { ok: false, error: "switch" });
  ipcMain.handle("Use Brian:remove-account", (event, key: unknown) =>
    isCurrentAccountSender(event.sender.id) && event.senderFrame === event.sender.mainFrame && typeof key === "string"
      ? removeDeploymentAccount(key)
      : { ok: false, error: "remove" });
  for (const action of ["update-account-presentation", "move-account"] as const) {
    ipcMain.handle(`Use Brian:${action}`, (event, key: unknown, input: unknown) => {
      if (!isCurrentAccountSender(event.sender.id) || event.senderFrame !== event.sender.mainFrame ||
        changingTarget || selectingAccount || connectingDeployment || removingAccount || typeof key !== "string") return { ok: false };
      const ok = action === "move-account"
        ? deploymentAccounts.move(key, input)
        : deploymentAccounts.updatePresentation(key, input);
      return ok ? { ok: true, accounts: deploymentAccounts.rows(accountTarget()) } : { ok: false };
    });
  }
  ipcMain.handle("Use Brian:select-cloud", async (event) => {
    const ok = isCurrentAccountSender(event.sender.id) && await useCloud();
    const pendingLink = linkNavigation.state();
    if (ok && pendingLink) linkNavigation.retry(pendingLink.requestId);
    return { ok };
  });

  ipcMain.handle("Use Brian:get-link-navigation", (event) =>
    isTrustedLinkSender(event) ? linkNavigation.state() : null);
  ipcMain.handle("Use Brian:link-navigation-action", async (event, input: unknown) => {
    if (!isTrustedLinkSender(event) || !input || typeof input !== "object") return false;
    const value = input as { requestId?: unknown; action?: unknown; key?: unknown };
    if (typeof value.requestId !== "string" || typeof value.action !== "string") return false;
    switch (value.action) {
      case "choose":
        if (typeof value.key !== "string") return false;
        await linkNavigation.choose(value.requestId, value.key);
        return true;
      case "retry":
        linkNavigation.retry(value.requestId);
        return true;
      case "browser":
        linkNavigation.openInBrowser(value.requestId);
        return true;
      case "cancel":
        linkNavigation.cancel(value.requestId);
        return true;
      case "acknowledge":
        linkNavigation.acknowledge(value.requestId);
        return true;
      default:
        return false;
    }
  });

  // Bundled-mode token bridge: the preload reads/writes the Bearer token here.
  // Registered only in bundled mode so the thin shell exposes no token surface.
  if (cfg.bundled) {
    ipcMain.handle("Use Brian:refresh-tokens", (event) => refreshBundledTokens(event));
    ipcMain.on("Use Brian:get-tokens", (event) => {
      const t = isCurrentAccountSender(event.sender.id) ? readStoredTokens() : null;
      // Synchronous reply (the renderer's AuthSource getters are sync). Hand back
      // only the renderer-facing subset, never the raw stored record.
      event.returnValue = t
        ? { accessToken: t.accessToken, refreshToken: t.refreshToken, user: t.user }
        : null;
    });
    ipcMain.on("Use Brian:set-tokens", (event, tokens: unknown) => {
      if (isCurrentAccountSender(event.sender.id)) persistRendererTokens(tokens);
    });
    ipcMain.on("Use Brian:clear-tokens", (event) => {
      if (isCurrentAccountSender(event.sender.id)) clearStoredTokens();
    });
  }

  ipcMain.on("embedded-browser:theme", (event, input: unknown) => {
    if (changingTarget || selectingAccount || removingAccount || browserIdentityChanging || !trustedTokenSender(event)) return;
    embeddedBrowser.setTheme(input);
    // Keep the Windows min/max/close overlay the color of app-web's top row.
    if (process.platform === "win32") {
      const theme = parseBrowserTheme(input);
      if (theme && mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) {
        mainWindow.host.setTitleBarOverlay(titleBarOverlayFromTheme(theme));
      }
    }
  });

  ipcMain.handle("Use Brian:browser-control", async (event, input: unknown) => {
    const trusted = () => !changingTarget && !selectingAccount && !removingAccount &&
      !browserIdentityChanging && trustedTokenSender(event);
    if (!trusted() || !input || typeof input !== "object") return { ok: false };
    const type = (input as { type?: unknown }).type;
    // The native device setting governs pairing and command execution.
    if (type === "status" || type === "request-control") return { ok: true, hasControl: embeddedBrowser.status().browserEnabled, ...embeddedBrowser.status() };
    if (type === "set-enabled") {
      try { embeddedBrowser.setEnabled((input as { enabled?: unknown }).enabled); }
      catch { return { ok: false, ...embeddedBrowser.status() }; }
      return { ok: true, ...embeddedBrowser.status() };
    }
    if (type === "show") { embeddedBrowser.show(); return { ok: true }; }
    // The Chat side pane's browser slot and live-turn chat (chat-parity T7).
    // CSS px from the app frame, scaled to window DIP by its own zoom.
    if (type === "pane-slot" || type === "pane-chat") return { ok: embeddedBrowser.pane(input, event.sender.getZoomFactor()) };
    if (type === "cancel") { embeddedBrowser.cancelPending(); return { ok: true }; }
    if (type === "disconnect") { embeddedBrowser.dispose(true); return { ok: true }; }
    if (type !== "pair") return { ok: false };
    const config = cfg;
    const user = cfg.bundled ? readStoredTokens()?.user : parseUserCookieValue(await readJarCookie("user"));
    if (!trusted() || config !== cfg || !user?.id) return { ok: false };
    try {
      const scope = JSON.stringify([cfg.appOrigin, user.id]);
      if (browserPairing(input, scope).userId !== user.id) return { ok: false };
      return { ok: await embeddedBrowser.pair(input, scope) };
    } catch { return { ok: false }; }
  });

  app.whenReady().then(async () => {
    if (app.isPackaged) {
      void registerFirefoxNativeHost({
        platform: process.platform,
        home: homedir(),
        userData: app.getPath("userData"),
        executablePath:
          process.platform === "linux" && process.env.APPIMAGE
            ? process.env.APPIMAGE
            : app.getPath("exe"),
      }).catch((error) => console.warn("Failed to register Firefox native host", error));
    }
    // macOS resolves `usebrian://` through the bundle Info.plist (the `protocols:`
    // block in electron-builder.yml). Windows/Linux register the running executable
    // with the OS; an UNPACKAGED Windows dev run must pass execPath + the script
    // path explicitly, or the scheme would point at the bare electron binary.
    if (process.platform === "win32" && !app.isPackaged) {
      app.setAsDefaultProtocolClient(cfg.protocolScheme, process.execPath, [
        resolve(process.argv[1] ?? ""),
      ]);
    } else {
      app.setAsDefaultProtocolClient(cfg.protocolScheme);
    }

    await migrateLegacyCookies(accountTarget());
    if (cfg.target !== "cloud") await migrateLegacyCookies(cloudTarget());
    migrateLegacyTokens();
    await prepareAccessForStartup();
    await refreshCloudPublicConfig();
    installAccessRequestHook();
    startAccessGrantKeepalive();
    await startSessionKeepalive();

    installSessionPolicies();

    // Before the first menu/tray build so their update item reflects the gate.
    startAutoUpdate();
    mainWindow = createWindow();
    const recoveredLink = readPendingLink();
    if (recoveredLink) linkNavigation.restore(recoveredLink);
    refreshAppMenu();
    tray = createTray();
    syncAwakeBrianMode();
    screen.on("display-added", positionBrianPet);
    screen.on("display-removed", positionBrianPet);
    screen.on("display-metrics-changed", positionBrianPet);

    const ok = globalShortcut.register(cfg.quickCaptureHotkey, summonAndCapture);
    if (!ok) console.warn(`Failed to register hotkey: ${cfg.quickCaptureHotkey}`);
    const recOk = globalShortcut.register(cfg.recordHotkey, summonAndRecord);
    if (!recOk) console.warn(`Failed to register hotkey: ${cfg.recordHotkey}`);

    if (pendingUrl) {
      handleIncomingUrl(pendingUrl);
      pendingUrl = null;
    }

    app.on("activate", () => { if (!changingTarget) focusWindow(ensureWindow()); });
  });

  // Tray app on every desktop OS: stay resident when the window is closed so the
  // brain is one click away from the tray and the global quick-capture hotkey keeps
  // working. Quit is explicit (tray / app-menu Quit). Previously this quit on
  // non-darwin, which on Windows tore down the tray + hotkey the instant the window
  // closed — defeating the always-available model the tray exists for. The window
  // is recreated on demand by `ensureWindow()` (tray click / hotkey / deep link).
  app.on("window-all-closed", () => {
    // intentional no-op — stay resident until the user quits explicitly.
  });

  app.on("before-quit", (event) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    event.preventDefault();
    void retireAccountView(mainWindow).then((closed) => { if (closed) app.quit(); });
  });

  app.on("will-quit", () => {
    embeddedBrowser.dispose();
    globalShortcut.unregisterAll();
    stopAwakeBrianBlocker();
  });
}

// Keep the tray reference alive for the GC.
void tray;

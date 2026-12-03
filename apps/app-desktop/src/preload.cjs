// Sandboxed preload (CommonJS — sandboxed preloads cannot be ESM).
//
// Exposes the bridge the renderer can reach. In every mode it offers `signIn()`
// (ask the main process to start the system-browser sign-in flow) and
// `signOut()` (ask the main process to clear this shell's own session — cookies
// in the thin shell, the safeStorage token in bundled mode — and reload to the
// sign-in landing). The bridge also exposes fixed native actions such as
// macOS Siri setup; arbitrary setup URLs never cross this boundary. In
// **bundled mode** (main passes `--usebrian-bundled` via
// webPreferences.additionalArguments) it additionally exposes the Bearer-token
// bridge that activates app-web's `desktopAuthSource` (lib/desktop-auth-source.ts).
// The thin remote shell does NOT pass that flag, so the token methods stay absent
// and `isDesktopAuth()` stays false — the cookie auth path is untouched.
//
// `signOut()` exists in BOTH modes (unlike the token bridge): the web logout UI
// must route through the shell so it clears the in-app session in place, instead
// of bouncing to the primary's `/api/auth/logout` — in Electron that primary URL
// is an external origin, so the nav policy opens it in the SYSTEM browser, which
// signs the user out of the *web* session while leaving the desktop session live.
//
// Spec: docs/architecture/features/app-desktop.md → "Sign-in landing" + "Sign-out";
//       docs/plans/canvas-desktop-bundled-offline.md → Phase 1 ("Remaining wiring").
const { contextBridge, ipcRenderer, webFrame } = require("electron");

// Main sends this only to the app webContents, never the embedded browser.
// Keep everything here: sandboxed preloads cannot require local helpers.
const dockStyleId = "usebrian-native-browser-dock-style";
const maxDockContentWidth = 100000; // DIP; reject corrupt/unbounded host geometry.
let dockLayout = null;
let publishedDockWidth = null;

function applyBrowserDockLayout() {
  const root = document.documentElement;
  if (!root || !dockLayout) return;
  let width = null;
  if (dockLayout.reservedWidth > 0) {
    const zoom = webFrame.getZoomFactor();
    if (!Number.isFinite(zoom) || zoom <= 0) return;
    width = (dockLayout.contentWidth - dockLayout.reservedWidth) / zoom;
    if (!Number.isFinite(width)) return;
    let style = document.getElementById(dockStyleId);
    if (!style) {
      style = document.createElement("style");
      style.id = dockStyleId;
      style.textContent = `html[data-native-browser-docked] > body {
        box-sizing: border-box !important;
        margin: 0 !important;
        width: var(--native-app-width) !important;
        min-width: 0 !important;
        max-width: none !important;
        height: 100vh !important;
        min-height: 0 !important;
        contain: layout paint !important;
      }`;
      // Outside the React root AND head, so head replacement cannot remove it.
      root.appendChild(style);
    }
    root.style.setProperty("--native-app-width", `${width}px`);
    root.setAttribute("data-native-browser-docked", "");
  } else {
    root.removeAttribute("data-native-browser-docked");
    root.style.removeProperty("--native-app-width");
  }
  if (width !== publishedDockWidth) {
    // Update before dispatch: measuring hooks may synchronously trigger resize.
    publishedDockWidth = width;
    window.dispatchEvent(new CustomEvent("usebrian:browser-dock-layout"));
  }
}

ipcRenderer.on("embedded-browser:dock-layout", (_event, payload) => {
  if (!payload || typeof payload !== "object") return;
  const { reservedWidth, contentWidth } = payload;
  if (!Number.isFinite(reservedWidth) || !Number.isFinite(contentWidth)
      || contentWidth <= 0 || contentWidth > maxDockContentWidth
      || reservedWidth < 0 || reservedWidth >= contentWidth) return;
  dockLayout = { reservedWidth, contentWidth };
  applyBrowserDockLayout();
});
// IPC may precede document creation. Chromium also resizes the CSS viewport
// when page zoom changes; always read the current zoom rather than caching it.
document.addEventListener("DOMContentLoaded", applyBrowserDockLayout);
window.addEventListener("resize", applyBrowserDockLayout);

// Publish only resolved, allowlisted app tokens, never stylesheet text or URLs.
const browserThemeTokens = [
  "background", "foreground", "sidebar", "sidebar-foreground",
  "muted-foreground", "border", "primary", "accent", "accent-foreground",
  "destructive", "ring", "sidebar-accent", "sidebar-accent-foreground",
];
let themeFramePending = false;
let publishedTheme = null;
let themeReady = false;

function publishBrowserTheme() {
  if (!themeReady || typeof window.getComputedStyle !== "function") return;
  const root = document.documentElement;
  if (!root || !document.body) return;
  const rootStyle = window.getComputedStyle(root);
  // Sign-in/offline landings do not have app tokens. Do not replace the host's
  // theme with inherited browser defaults while navigating through them.
  if (!rootStyle.getPropertyValue("--background").trim()) return;
  const probe = document.createElement("span");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText = "position:fixed;visibility:hidden;pointer-events:none;width:0;height:0;transition:none!important;animation:none!important;";
  document.body.appendChild(probe);
  try {
    const colors = {};
    for (const token of browserThemeTokens) {
      probe.style.setProperty("color", `var(--${token})`, "important");
      colors[token] = window.getComputedStyle(probe).color;
    }
    probe.style.setProperty("border-radius", "var(--radius)", "important");
    const theme = {
      colors,
      // The app applies its resolved mode on html. A forced light mode must
      // remain light even when prefers-color-scheme says dark (and vice versa).
      colorScheme: root.classList.contains("dark") || rootStyle.colorScheme === "dark" ? "dark" : "light",
      radius: window.getComputedStyle(probe).borderRadius,
      fontFamily: window.getComputedStyle(document.body).fontFamily,
    };
    const serialized = JSON.stringify(theme);
    if (serialized !== publishedTheme) {
      ipcRenderer.send("embedded-browser:theme", theme);
      publishedTheme = serialized;
    }
  } finally {
    probe.remove();
  }
}

function scheduleBrowserTheme() {
  if (!themeReady || themeFramePending) return;
  themeFramePending = true;
  const publish = () => {
    themeFramePending = false;
    publishBrowserTheme();
  };
  if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(publish);
  else publish();
}

function startBrowserTheme() {
  if (themeReady) return;
  themeReady = true;
  if (typeof MutationObserver === "function") {
    const observer = new MutationObserver(scheduleBrowserTheme);
    if (document.documentElement) observer.observe(document.documentElement, {
      attributes: true, attributeFilter: ["class", "style", "data-palette"],
    });
    if (document.head) observer.observe(document.head, {
      subtree: true, childList: true, characterData: true, attributes: true,
    });
    // Deliberately no body/subtree observer: the probe must not feed back.
  }
  // A newly inserted stylesheet may finish loading after its head mutation.
  if (document.head && typeof document.head.addEventListener === "function") {
    document.head.addEventListener("load", scheduleBrowserTheme, true);
  }
  if (typeof window.matchMedia === "function") {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    if (typeof media.addEventListener === "function") media.addEventListener("change", scheduleBrowserTheme);
    else if (typeof media.addListener === "function") media.addListener(scheduleBrowserTheme);
  }
  scheduleBrowserTheme();
}
ipcRenderer.on("embedded-browser:request-theme", () => {
  // A newly created/restarted host has not seen the last published theme.
  publishedTheme = null;
  scheduleBrowserTheme();
});
document.addEventListener("DOMContentLoaded", startBrowserTheme);
if (document.readyState === "interactive" || document.readyState === "complete") startBrowserTheme();

const sessionClearedListeners = new Set();
let clearTokenCache = () => {};
let restoreTokenCache = () => {};
const sessionRestoredListeners = new Set();
ipcRenderer.on("Use Brian:session-restored", () => {
  restoreTokenCache();
  for (const callback of sessionRestoredListeners) callback();
});
ipcRenderer.on("Use Brian:session-cleared", (_event, reason) => {
  clearTokenCache();
  for (const callback of sessionClearedListeners) callback(reason === "logout" ? "logout" : "expired");
});
const deploymentListeners = new Set();
let pendingDeployment = null;
ipcRenderer.on("Use Brian:choose-deployment", (_event, url) => {
  if (typeof url !== "string") return;
  pendingDeployment = url;
  if (deploymentListeners.size) {
    pendingDeployment = null;
    for (const callback of deploymentListeners) callback(url);
  }
});
const messageBrianListeners = new Set();
let messageBrianPending = false;
const useBrianListeners = new Set();
let useBrianPending = false;
const brianNearbyListeners = new Set();
const updateStatusListeners = new Set();
const linkNavigationListeners = new Set();
const linkDeliveryListeners = new Set();
let pendingLinkDelivery = null;
let brianNearby = ipcRenderer.sendSync("Use Brian:get-brian-nearby-state") === true;
ipcRenderer.on("Use Brian:message-brian", () => {
  if (messageBrianListeners.size === 0) {
    messageBrianPending = true;
    return;
  }
  for (const listener of messageBrianListeners) listener();
});
ipcRenderer.on("Use Brian:use-brian", () => {
  if (useBrianListeners.size === 0) {
    useBrianPending = true;
    return;
  }
  for (const listener of useBrianListeners) listener();
});
ipcRenderer.on("Use Brian:brian-nearby-state", (_event, enabled) => {
  brianNearby = enabled === true;
  for (const listener of brianNearbyListeners) listener(brianNearby);
});
ipcRenderer.on("Use Brian:update-status", (_event, status) => {
  for (const listener of updateStatusListeners) listener(status || null);
});
// The shell's browser reports the tabs Brian opens, so the Chat side pane can
// show them as `browser` tabs (chat-parity T7, D8). Only a validated copy of
// the fields reaches the app.
const browserPaneListeners = new Set();
ipcRenderer.on("embedded-browser:pane", (_event, payload) => {
  if (!payload || typeof payload !== "object" || (payload.type !== "tab-opened" && payload.type !== "tab-updated")) return;
  const { chatKey, browserId, url, title } = payload;
  if ((chatKey !== null && typeof chatKey !== "string") || typeof browserId !== "string" || typeof url !== "string") return;
  const event = payload.type === "tab-opened"
    ? { type: "tab-opened", chatKey, browserId, url }
    : { type: "tab-updated", chatKey, browserId, url, title: typeof title === "string" ? title : null };
  for (const listener of browserPaneListeners) listener(event);
});
ipcRenderer.on("Use Brian:link-navigation-state", (_event, state) => {
  for (const listener of linkNavigationListeners) listener(state || null);
});
ipcRenderer.on("Use Brian:link-navigation-delivery", (_event, requestId) => {
  if (typeof requestId !== "string") return;
  if (linkDeliveryListeners.size === 0) {
    pendingLinkDelivery = requestId;
    return;
  }
  for (const listener of linkDeliveryListeners) listener(requestId);
});

/** @type {Record<string, unknown>} */
const bridge = {
  // The host OS, so app-web can gate macOS-only chrome (e.g. the traffic-light
  // inset in `.is-canvas-desktop`) without shipping a new desktop build.
  platform: process.platform,
  // Main validates the trusted sender; websites never receive this preload.
  browserControl: (message) => ipcRenderer.invoke("Use Brian:browser-control", message),
  // The browser lives inside the Chat side pane (chat-parity T7): the app
  // reports its slot through `browserControl({ type: "pane-slot" | "pane-chat" })`
  // and hears Brian's tabs here. App-web checks this exact protocol number;
  // older shells omit it and keep the native dock.
  browserPaneProtocol: 1,
  onBrowserPane: (callback) => {
    if (typeof callback !== "function") return () => {};
    browserPaneListeners.add(callback);
    return () => browserPaneListeners.delete(callback);
  },
  // Native macOS traffic lights stay in window coordinates while page zoom
  // scales app-web's CSS pixels. Expose only the current numeric factor so the
  // workspace chrome can keep its 76px clearance invariant. `webFrame` is used
  // here in preload because the sandboxed renderer cannot import Electron.
  getZoomFactor: () => webFrame.getZoomFactor(),
  // Local/self-hosted targets may put their browser-facing API on a separate
  // gateway-protected origin. The renderer uses this non-secret marker to opt
  // REST/SSE into Chromium credentials so that origin's gateway cookie is sent.
  gatewayCredentials: process.argv.includes("--usebrian-local-target"),
  // Dock recorder capability. The renderer uses this explicit promise instead
  // of guessing from a user agent; old shells omit it and remain mic-only.
  systemAudioCapture: process.platform === "darwin" || process.platform === "win32",
  // Await the one-shot, frame-bound intent before requesting display media.
  // Audio-only intent uses the app frame instead of a physical display.
  prepareDisplayCapture: (intent) =>
    ipcRenderer.invoke("Use Brian:prepare-display-capture", intent),
  // Screen-capture source picker (docs/architecture/media/live-capture.md ->
  // "Capture sources"): the renderer lists shareable windows and points the
  // shell's NEXT display-media grant at the picked one. Old shells omit these
  // and the recorder hides the specific-window option.
  captureSourcePicker: true,
  listCaptureSources: (kind) =>
    ipcRenderer.invoke(
      "Use Brian:list-capture-sources",
      kind === "screen" ? "screen" : "window",
    ),
  setCaptureSource: (id) =>
    ipcRenderer.send(
      "Use Brian:set-capture-source",
      typeof id === "string" ? id : null,
    ),
  signIn: (options) => ipcRenderer.send("Use Brian:sign-in", options),
  onSessionCleared: (callback) => {
    if (typeof callback !== "function") return () => {};
    sessionClearedListeners.add(callback);
    ipcRenderer.send("Use Brian:session-guard-ready", true);
    return () => {
      sessionClearedListeners.delete(callback);
      if (!sessionClearedListeners.size) ipcRenderer.send("Use Brian:session-guard-ready", false);
    };
  },
  onSessionRestored: (callback) => {
    if (typeof callback !== "function") return () => {};
    sessionRestoredListeners.add(callback);
    return () => sessionRestoredListeners.delete(callback);
  },
  getSignInState: () => ipcRenderer.invoke("Use Brian:get-sign-in-state"),
  onSignInState: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("Use Brian:sign-in-state", listener);
    return () => ipcRenderer.removeListener("Use Brian:sign-in-state", listener);
  },
  reopenSignIn: () => ipcRenderer.send("Use Brian:reopen-sign-in"),
  cancelSignIn: () => ipcRenderer.send("Use Brian:cancel-sign-in"),
  signOut: () => ipcRenderer.send("Use Brian:sign-out"),
  // macOS Settings -> Preferences uses this fixed, argument-free action to
  // open the bundled shortcut import. app-web hides it on every other OS.
  openSiriSetup: () => ipcRenderer.invoke("Use Brian:open-siri-setup"),
  // One-shot native Ask payload. Only the selected trusted app renderer can
  // consume the prompt; app-web routes carry at most a `useBrian=1` signal.
  takeUseBrianPrompt: () =>
    ipcRenderer.sendSync("Use Brian:take-use-brian-prompt"),
  // Fixed wake-up event for a native Use Brian request. The prompt itself
  // stays main-process-only until the trusted renderer consumes it above.
  // Queue one event so a window load cannot outrun React hydration.
  onUseBrian: (callback) => {
    if (typeof callback !== "function") return () => {};
    useBrianListeners.add(callback);
    if (useBrianPending) {
      useBrianPending = false;
      queueMicrotask(() => callback());
    }
    return () => useBrianListeners.delete(callback);
  },
  isBrianNearby: () => brianNearby,
  onBrianNearbyChange: (callback) => {
    if (typeof callback !== "function") return () => {};
    brianNearbyListeners.add(callback);
    return () => brianNearbyListeners.delete(callback);
  },
  // Shell self-update chip (footer, beside the sync status): `null`, a
  // `{ phase: "downloading", version, percent }`, or `{ phase: "ready", version }`.
  // `installUpdate` applies a staged update now (the app relaunches).
  getUpdateStatus: () => ipcRenderer.invoke("Use Brian:get-update-status"),
  onUpdateStatus: (callback) => {
    if (typeof callback !== "function") return () => {};
    updateStatusListeners.add(callback);
    return () => updateStatusListeners.delete(callback);
  },
  installUpdate: () => ipcRenderer.send("Use Brian:install-update"),
  setCompanionContext: (workspaceId, assistantId) =>
    ipcRenderer.send("Use Brian:set-companion-context", workspaceId, assistantId),
  // The offline landing's "Retry" button asks the shell to reload the app now.
  // Present in every mode (like signIn/out); the offline landing is shell-owned.
  retry: () => ipcRenderer.send("Use Brian:retry-load"),
  // Multi-account. `addAccount` starts the system-browser sign-in for a SECOND
  // account (stash, don't replace); `switchAccount` swaps the active account to a
  // saved one and resolves to `{ ok }` / `{ ok:false, error }` so the switcher
  // can show an inline message and clear its per-row spinner. Present in every
  // mode (like signIn/out); bundled mode keeps a deployment-scoped directory.
  addAccount: () => ipcRenderer.send("Use Brian:add-account"),
  updateAccountPresentation: (key, presentation) => ipcRenderer.invoke("Use Brian:update-account-presentation", key, presentation),
  moveAccount: (key, direction) => ipcRenderer.invoke("Use Brian:move-account", key, direction),
  listAccounts: () => ipcRenderer.invoke("Use Brian:list-accounts"),
  selectAccount: (key) => ipcRenderer.invoke("Use Brian:select-account", key),
  removeAccount: (key) => ipcRenderer.invoke("Use Brian:remove-account", key),
  selectCloud: () => ipcRenderer.invoke("Use Brian:select-cloud"),
  showAccounts: () => ipcRenderer.send("Use Brian:show-accounts"),
  chooseDeployment: () => ipcRenderer.send("Use Brian:choose-deployment"),
  onChooseDeployment: (callback) => {
    if (typeof callback !== "function") return () => {};
    deploymentListeners.add(callback);
    ipcRenderer.send("Use Brian:account-dialog-ready", true);
    // Defer consumption until after StrictMode's mount/unmount probe.
    queueMicrotask(() => {
      if (deploymentListeners.has(callback) && pendingDeployment !== null) {
        const url = pendingDeployment;
        pendingDeployment = null;
        callback(url);
      }
    });
    return () => {
      deploymentListeners.delete(callback);
      if (!deploymentListeners.size) ipcRenderer.send("Use Brian:account-dialog-ready", false);
    };
  },
  switchAccount: (id) => ipcRenderer.invoke("Use Brian:switch-account", id),
  // Dual target (docs/plans/consumer-local-experience.md §2.2). `runLocal`
  // probes a local/self-hosted brain's paired API (`null` = the launcher
  // default address) and resolves `{ ok }` / `{ ok:false, error, url }`; on
  // success the shell opens the saved deployment in this running app. `useCloud`
  // opens the cloud account. Present in every mode; the landing that
  // calls them is shell-owned.
  runLocal: (url) =>
    ipcRenderer.invoke("Use Brian:run-local", typeof url === "string" ? url : null),
  // Deployment-aware navigation recovery. State contains only display-safe
  // origin/account labels and fixed actions; credentials and fetch stay in main.
  getLinkNavigation: () => ipcRenderer.invoke("Use Brian:get-link-navigation"),
  onLinkNavigation: (callback) => {
    if (typeof callback !== "function") return () => {};
    linkNavigationListeners.add(callback);
    return () => linkNavigationListeners.delete(callback);
  },
  linkNavigationAction: (requestId, action, key) =>
    ipcRenderer.invoke("Use Brian:link-navigation-action", { requestId, action, key }),
  onLinkNavigationDelivery: (callback) => {
    if (typeof callback !== "function") return () => {};
    linkDeliveryListeners.add(callback);
    if (pendingLinkDelivery !== null) {
      const requestId = pendingLinkDelivery;
      pendingLinkDelivery = null;
      queueMicrotask(() => {
        if (linkDeliveryListeners.has(callback)) callback(requestId);
      });
    }
    return () => linkDeliveryListeners.delete(callback);
  },
  // Cloudflare Access Managed OAuth progress for the shell-owned local-target
  // landing. The callback receives status strings only; credentials and
  // endpoint metadata never cross into the renderer. Return an unsubscribe
  // function so a future SPA landing can clean up just as safely.
  onAccessAuthState: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, state) => {
      if (state === "checking" || state === "browser" || state === "approved") {
        callback(state);
      }
    };
    ipcRenderer.on("Use Brian:access-auth-state", listener);
    return () => ipcRenderer.removeListener("Use Brian:access-auth-state", listener);
  },
  useCloud: () => ipcRenderer.send("Use Brian:use-cloud"),
  // Dock live recording (docs/architecture/media/live-capture.md): app-web
  // signals a latched capture starting/ending so the shell can show/close the
  // floating always-on-top recorder overlay window.
  setRecording: (on) => ipcRenderer.send("Use Brian:recording-state", on === true),
  // Connector OAuth (Google / Notion). The web flow's browser-cookie CSRF can't
  // survive the Electron→system-browser jar split, so the connectors page hands
  // the built provider authorize URL (minus `state`) to the shell, which drives
  // an RFC 8252 loopback flow and navigates back to the connectors page on done.
  // Spec: docs/plans/desktop-connector-oauth-return.md.
  connectConnector: (req) => ipcRenderer.send("Use Brian:connect-connector", req),
  // The always-on-top Brian companion asks the already-mounted workspace
  // chrome to reveal its existing composer. Queue one intent until hydration
  // subscribes so a cold window can never drop the click.
  onMessageBrian: (callback) => {
    if (typeof callback !== "function") return () => {};
    messageBrianListeners.add(callback);
    if (messageBrianPending) {
      messageBrianPending = false;
      queueMicrotask(() => {
        callback();
      });
    }
    return () => messageBrianListeners.delete(callback);
  },
  acknowledgeMessageBrian: () => ipcRenderer.send("Use Brian:message-brian-consumed"),
  // The dedicated chat renderer mirrors its display-only lifecycle onto the
  // local companion. Main validates both sender identity and payload shape.
  setCompanionState: (state) => ipcRenderer.send("Use Brian:companion-state", state),
};

if (process.argv.includes("--usebrian-bundled")) {
  // Seed the token cache synchronously at load so the first authFetch has a
  // token without an async round-trip; the `AuthSource` getters are sync.
  let cache = ipcRenderer.sendSync("Use Brian:get-tokens") || null;
  clearTokenCache = () => { cache = null; };
  restoreTokenCache = () => { cache = ipcRenderer.sendSync("Use Brian:get-tokens") || null; };

  bridge.getAccessToken = () => (cache && cache.accessToken) || null;
  bridge.getRefreshToken = () => (cache && cache.refreshToken) || null;
  // The file: renderer has no app-domain `user` cookie. Expose only the
  // display identity from the encrypted token record so app-web can use the
  // same name/email/photo as the browser without exposing any extra credential.
  bridge.getCurrentUser = () => (cache && cache.user) || null;
  // Local authored caches use the active native identity, not file:// cookies.
  bridge.getUserId = () => (cache && cache.user && cache.user.id) || null;
  bridge.refreshTokens = async () => {
    // Main owns the selected deployment's transport and durable session. Update
    // only this renderer's cache; a second set/clear IPC could race a switch.
    const result = await ipcRenderer.invoke("Use Brian:refresh-tokens");
    if (result.kind === "ok") cache = result.tokens;
    else if (result.kind === "unauthenticated") cache = null;
    return result;
  };
  // Older builds could persist a verified token pair without its nullable profile.
  // Recover from the selected deployment without blocking offline startup.
  let recoveringUser = false;
  const recoverStoredUser = async () => {
    if (recoveringUser || !cache?.refreshToken || cache.user?.id) return;
    recoveringUser = true;
    try {
      const result = await bridge.refreshTokens();
      if (result.kind === "ok" && result.tokens.user?.id) {
        for (const callback of sessionRestoredListeners) callback();
      }
    } catch { /* Main retains saved credentials after transport failures. */ }
    finally { recoveringUser = false; }
  };
  document.addEventListener("DOMContentLoaded", recoverStoredUser);
  window.addEventListener("online", recoverStoredUser);
  window.addEventListener("focus", recoverStoredUser);
  bridge.setTokens = (tokens) => {
    // Update the local cache first (so a subsequent sync getAccessToken sees the
    // rotated token immediately), then persist to safeStorage via main.
    cache = tokens || null;
    ipcRenderer.send("Use Brian:set-tokens", tokens);
  };
  bridge.clear = () => {
    cache = null;
    ipcRenderer.send("Use Brian:clear-tokens");
  };
}

// Dual-expose during the rebrand transition: `usebrianDesktop` is canonical;
// `sidanclawDesktop` keeps pre-rebrand app-web builds (which read only the
// legacy name) working against this shell. app-web reads via its
// `desktopBridge()` accessor (canonical first). Drop the legacy expose only
// when no deployed app-web still reads it.
contextBridge.exposeInMainWorld("usebrianDesktop", bridge);
contextBridge.exposeInMainWorld("sidanclawDesktop", bridge);

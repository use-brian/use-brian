import { randomUUID } from "node:crypto";
import { BrowserFiles } from "./browser-files.js";
import type { BrowserTheme } from "./browser-theme.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BaseWindow, type BrowserWindow, WebContentsView, ipcMain, session, type WebContents, type IpcMainEvent, type Session, type View } from "electron";

const COMMAND = "embedded-browser:command";
const STATE = "embedded-browser:state";
const TOOLBAR_HEIGHT = 128;
const DEFAULT_URL = "https://www.google.com/";
const toolbarPath = fileURLToPath(new URL("./embedded-browser.html", import.meta.url));
const toolbarUrl = pathToFileURL(toolbarPath).href;
const activeSessions = new WeakSet<Session>();

// Navigation/redirect/network boundaries remain strict. Only typed addresses get a default scheme.
function validWebUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

/** Normalize human-entered addresses without permitting explicit unsafe schemes. */
export function browserAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const address = value.trim();
  if (!address || address.length > 16_384 || /[\s\\]/.test(address)) return null;
  const hostPort = /^(?:localhost|(?:[^/?#:\s]+\.)+[^/?#:\s]+):\d+(?:[/?#]|$)/i.test(address);
  const hasScheme = /^[a-z][a-z\d+.-]*:/i.test(address);
  if (address.startsWith("//")) return validWebUrl(`https:${address}`);
  if (address.startsWith("/")) return null;
  return validWebUrl(hasScheme && !hostPort ? address : `https://${address}`);
}

export type BrowserDock = BrowserWindow | { host: BaseWindow; webContents: WebContents };

type Callbacks = {
  stop: () => void; closed: () => void; tabClosed: (id: number) => void; detached: (id: number) => void;
  /** The user closed the last tab: the host has nothing left to show (T8). */
  empty?: () => void;
};
/**
 * `taskOwned`: opened by Brian for a task still in control; it becomes the
 * user's when control is released (chat-parity D10). `chatKey`: the Chat
 * conversation whose side pane shows the tab (T7); null in the legacy dock.
 */
/** `announced`: the app shows this tab in its chat's side pane, so it hears where the tab goes (D7, D8). */
type Tab = { id: number; handle: string; taskOwned: boolean; chatKey: string | null; announced: boolean; contents: WebContents; view: WebContentsView };
/** The Chat side pane's browser slot, in window DIP (T7). A null rect hides the browser. */
export type BrowserSlot = { chatKey: string | null; rect: { x: number; y: number; width: number; height: number } | null };

/** Owns an exclusive persistent browsing partition; never use an app deployment partition. */
export class EmbeddedBrowserHost {
  private readonly toolbar: WebContentsView;
  private readonly dockWindow: BaseWindow | null;
  // Retain event emitters: reading native BrowserWindow properties from its
  // closed callback is unsafe after Electron has destroyed the window.
  private readonly dockContents: WebContents | null;
  private readonly dockContentView: View | null;
  private detachedWindow: BaseWindow | null = null;
  private owner!: BaseWindow;
  private docked: boolean;
  private userCollapsed = false;
  private collapsed = false;
  private preferredWidth = 480;
  private panelWidth = 480;
  private maxWidth = 480;
  private readonly browsingSession: Session;
  private readonly entries = new Map<number, Tab>();
  private selected: number | null = null;
  private status = "";
  private readonly profileName: string | null;
  private theme: BrowserTheme | null = null;
  private disposed = false;
  /**
   * Pane mode (chat-parity T7): set once the Chat side pane reports its slot.
   * The browser then lives inside that slot, never docked against the window
   * edge, and only the open chat's tabs are visible. Null = the legacy dock.
   */
  private slot: BrowserSlot | null = null;
  /** The chat a running task's new tabs belong to: the chat whose turn is live. */
  private taskChat: string | null = null;
  private readonly selectedByChat = new Map<string | null, number>();
  readonly files = new BrowserFiles(message => this.setStatus(message));

  constructor(partition: string, private readonly callbacks: Callbacks, options: { dockWindow?: BrowserDock | null; profileName?: string | null } = {}) {
    if (!partition.startsWith("persist:") || partition.length <= 8 || partition.startsWith("persist:deployment-")) {
      throw new Error("Embedded browser requires a dedicated persistent partition (not an app deployment partition)");
    }
    this.profileName = options.profileName ?? null;
    this.browsingSession = session.fromPartition(partition);
    if (this.browsingSession === session.defaultSession || activeSessions.has(this.browsingSession)) {
      throw new Error("Embedded browser partition is already in use");
    }
    activeSessions.add(this.browsingSession);
    this.browsingSession.setPermissionRequestHandler((_wc, _permission, reply) => reply(false));
    this.browsingSession.setPermissionCheckHandler(() => false);
    this.browsingSession.setDevicePermissionHandler(() => false);
    // Covers requests not initiated through ordinary navigation (including file/custom schemes).
    this.browsingSession.webRequest.onBeforeRequest((details, reply) => {
      const navigation = details.resourceType === "mainFrame" || details.resourceType === "subFrame";
      let allowed = !!validWebUrl(details.url);
      if (!navigation) {
        // Sites need in-memory images/media and websocket connections, but never local files.
        allowed ||= /^(data:|blob:|wss?:)/i.test(details.url);
      }
      reply({ cancel: !allowed });
    });
    // Inline PDFs otherwise open Chromium's internal viewer, whose document
    // bytes are not exposed by accessibility snapshots. Capture the real,
    // authenticated response as a download instead of refetching its URL.
    this.browsingSession.webRequest.onHeadersReceived((details, reply) => {
      const headers = details.responseHeaders ?? {};
      const contentType = Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type")?.[1]?.[0] ?? "";
      if (details.resourceType === "mainFrame" && /^application\/pdf(?:;|$)/i.test(contentType)) {
        const disposition = Object.keys(headers).find(name => name.toLowerCase() === "content-disposition");
        const original = disposition ? headers[disposition]?.[0] : undefined;
        if (disposition) delete headers[disposition];
        headers["Content-Disposition"] = [original?.replace(/^inline\b/i, "attachment") || "attachment"];
      }
      reply({ responseHeaders: headers });
    });
    this.browsingSession.on("will-download", this.onDownload);
    const dock = options.dockWindow;
    const frame = dock && ("host" in dock ? dock.host : dock);
    this.dockWindow = frame && !frame.isDestroyed() ? frame : null;
    this.docked = !!this.dockWindow;
    this.dockContents = this.docked && dock ? dock.webContents : null;
    this.dockContentView = this.dockWindow?.contentView ?? null;
    this.toolbar = new WebContentsView({
      webPreferences: {
        preload: fileURLToPath(new URL("./embedded-browser-preload.cjs", import.meta.url)),
        partition: `embedded-toolbar-${randomUUID()}`,
        sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true,
        webviewTag: false, navigateOnDragDrop: false,
      },
    });
    const toolbar = this.toolbar.webContents;
    toolbar.setZoomFactor(1);
    void toolbar.setVisualZoomLevelLimits(1, 1).catch(() => {});
    toolbar.on("zoom-changed", () => toolbar.setZoomFactor(1));
    toolbar.session.on("will-download", this.onDownload);
    this.owner = this.dockWindow ?? this.getDetachedWindow();
    this.owner.contentView.addChildView(this.toolbar);
    this.dockWindow?.on("resize", this.onLayout);
    // Native content bounds also change on programmatic resize/menu/fullscreen
    // transitions that do not consistently emit window resize on every platform.
    this.dockContentView?.on("bounds-changed", this.onLayout);
    this.dockWindow?.on("closed", this.onMainClosed);
    this.dockContents?.on("did-finish-load", this.onLayout);
    this.dockContents?.on("dom-ready", this.onLayout);
    toolbar.session.setPermissionRequestHandler((_wc, _permission, reply) => reply(false));
    toolbar.session.setPermissionCheckHandler(() => false);
    toolbar.session.setDevicePermissionHandler(() => false);
    toolbar.setWindowOpenHandler(() => ({ action: "deny" }));
    toolbar.on("will-navigate", event => event.preventDefault());
    toolbar.on("will-frame-navigate", event => event.preventDefault());
    toolbar.on("will-redirect", event => event.preventDefault());
    toolbar.on("did-finish-load", () => this.publish());
    ipcMain.on(COMMAND, this.onCommand);
    this.layout();
    void toolbar.loadFile(toolbarPath).catch(() => this.setStatus("Browser toolbar failed to load"));
    this.dockContents?.send("embedded-browser:request-theme");
  }

  async createTab(url: string, taskOwned: boolean): Promise<number> {
    const target = validWebUrl(url);
    if (!target) throw new Error("Only HTTP(S) URLs without embedded credentials are allowed");
    if (this.disposed) throw new Error("Embedded browser is closed");
    const view = new WebContentsView({ webPreferences: {
      session: this.browsingSession, sandbox: true, nodeIntegration: false,
      contextIsolation: true, webSecurity: true, webviewTag: false,
      navigateOnDragDrop: false, allowRunningInsecureContent: false, disableDialogs: true,
      // Deliberately no preload. The website has no bridge into the application.
    } });
    const contents = view.webContents;
    const id = contents.id;
    const chatKey = this.slot ? (taskOwned ? this.taskChat ?? this.slot.chatKey : this.slot.chatKey) : null;
    const tab: Tab = { id, handle: randomUUID(), taskOwned, chatKey, announced: taskOwned && this.slot !== null, contents, view };
    this.entries.set(id, tab);
    // about:blank exists only as the initial, empty document. Every subsequent
    // navigation/redirect, including subframes and popup destinations, must be HTTP(S).
    contents.on("will-frame-navigate", event => {
      if (!validWebUrl(event.url)) { event.preventDefault(); this.setStatus("Blocked non-HTTP(S) navigation"); }
    });
    contents.on("will-navigate", (event, destination) => {
      if (!validWebUrl(destination)) event.preventDefault();
    });
    contents.on("will-redirect", (event, destination) => {
      if (!validWebUrl(destination)) { event.preventDefault(); this.setStatus("Blocked non-HTTP(S) redirect"); }
    });
    contents.setWindowOpenHandler(() => {
      // Deny all popups: recreating a URL as a tab loses POST bodies and opener
      // semantics. Manual navigation is not a substitute for popup/OAuth support.
      this.setStatus("Popup blocked. Open the destination manually in a new tab; popup-based sign-in may not work.");
      return { action: "deny" };
    });
    contents.on("did-navigate", () => { this.publish(); this.announceUpdate(tab); });
    contents.on("did-navigate-in-page", () => { this.publish(); this.announceUpdate(tab); });
    contents.on("page-title-updated", () => { this.publish(); this.announceUpdate(tab); });
    contents.on("did-start-loading", () => this.publish());
    contents.on("did-stop-loading", () => this.publish());
    contents.on("render-process-gone", () => {
      this.setStatus("Tab renderer stopped. Reload to continue browsing.");
      this.notify(() => this.callbacks.detached(id));
    });
    contents.on("destroyed", () => this.removeTab(id));
    contents.on("before-input-event", (event, input) => {
      if ((input.control || input.meta) && input.key.toLowerCase() === "l") {
        event.preventDefault();
        this.toolbar.webContents.focus();
        this.toolbar.webContents.send("embedded-browser:focus-address");
      }
    });
    this.owner.contentView.addChildView(view);
    this.selectTab(id);
    // Brian opening a tab opens it in that chat's side pane (D8).
    if (tab.announced) this.sendPane({ type: "tab-opened", chatKey, browserId: tab.handle, url: target });
    await this.load(tab, target);
    return id;
  }

  selectTab(id: number): void {
    const target = this.entries.get(id);
    if (this.disposed || !target) return;
    this.selectedByChat.set(target.chatKey, id);
    // In pane mode a tab of another chat is selected for that chat only (T7).
    if (this.slot && target.chatKey !== this.slot.chatKey) { this.publish(); return; }
    this.selected = id;
    this.layout();
    if (!this.collapsed) this.entries.get(id)?.contents.focus();
    this.publish();
  }

  closeTab(id: number): void {
    const tab = this.entries.get(id);
    if (!tab) return;
    this.removeTab(id);
    if (!tab.contents.isDestroyed()) tab.contents.close({ waitForBeforeUnload: false });
  }

  tabs(): Array<{ id: number; handle: string; taskOwned: boolean; chatKey: string | null; contents: WebContents }> {
    return [...this.entries.values()].map(({ id, handle, taskOwned, chatKey, contents }) => ({ id, handle, taskOwned, chatKey, contents }));
  }
  /** The tabs the running task may use: its chat's in pane mode, every tab in the dock. */
  taskTabs(): ReturnType<EmbeddedBrowserHost["tabs"]> {
    if (!this.slot) return this.tabs();
    const chatKey = this.taskChat ?? this.slot.chatKey;
    return this.tabs().filter(tab => tab.chatKey === chatKey);
  }
  /** The task's selected tab (its chat's, in pane mode). */
  selectedId(): number | null {
    return this.slot ? this.selectedByChat.get(this.taskChat ?? this.slot.chatKey) ?? null : this.selected;
  }
  /**
   * The Chat side pane reports its browser slot (T7): the open chat and the
   * slot's rect, or null when the slot is hidden (another tab active, the
   * pane closed, a modal open). Switching chats swaps the visible tabs.
   */
  setSlot(slot: BrowserSlot): void {
    if (this.disposed) return;
    const chatChanged = !this.slot || this.slot.chatKey !== slot.chatKey;
    this.slot = slot;
    if (chatChanged) {
      const remembered = this.selectedByChat.get(slot.chatKey);
      const fallback = [...this.entries.values()].reverse().find(tab => tab.chatKey === slot.chatKey)?.id;
      this.selected = remembered !== undefined && this.entries.has(remembered) ? remembered : fallback ?? null;
    }
    this.layout();
  }
  /** The chat whose live turn owns a new task's tabs (null: the open chat). */
  setTaskChat(chatKey: string | null): void { this.taskChat = chatKey; }
  /** Control was released (T8, D10): every task tab is the user's now. */
  releaseTasks(): void {
    let changed = false;
    for (const tab of this.entries.values()) {
      if (tab.taskOwned) { tab.taskOwned = false; changed = true; }
    }
    if (changed) this.publish();
  }
  show(): void {
    if (this.disposed) return;
    this.userCollapsed = false;
    this.layout();
    this.owner.show();
    this.focusBrowser();
  }
  focusBrowser(): void {
    if (this.disposed) return;
    this.owner.focus();
    const tab = this.selected === null ? undefined : this.entries.get(this.selected);
    if (!this.collapsed && tab) tab.contents.focus();
    else this.toolbar.webContents.focus();
  }
  isDockedFocused(): boolean {
    return !this.disposed && this.docked && (this.toolbar.webContents.isFocused() ||
      (!this.collapsed && [...this.entries.values()].some(tab => tab.id === this.selected && !tab.contents.isDestroyed() && tab.contents.isFocused())));
  }
  setStatus(status: string): void { this.status = status; this.publish(); }
  setTheme(theme: BrowserTheme): void {
    if (this.disposed) return;
    this.theme = theme;
    this.publish();
  }
  destroy(): void {
    if (this.disposed) return;
    this.cleanup();
  }

  private readonly onDownload = (event: Electron.Event, item: Electron.DownloadItem, source: WebContents): void => {
    // Never grant downloads to the privileged toolbar or an unrelated renderer.
    if (this.disposed || ![...this.entries.values()].some(tab => tab.contents === source)) {
      event.preventDefault();
      return;
    }
    try { this.files.capture(item); }
    catch { event.preventDefault(); this.setStatus("Download could not be captured"); }
  };

  private readonly onCommand = (event: IpcMainEvent, command: unknown, value: unknown): void => {
    if (this.disposed || event.sender !== this.toolbar.webContents ||
        event.senderFrame !== this.toolbar.webContents.mainFrame || event.senderFrame.url !== toolbarUrl) return;
    const tab = this.selected === null ? undefined : this.entries.get(this.selected);
    try {
      switch (command) {
        case "detach": this.move(false); break;
        case "dock": this.move(true); break;
        case "collapse": this.userCollapsed = true; this.layout(); break;
        case "expand": this.userCollapsed = false; this.layout(); break;
        case "resize":
          if (this.docked && value && typeof value === "object" &&
              Object.keys(value).length === 1 && "width" in value &&
              typeof value.width === "number" && Number.isFinite(value.width)) {
            this.preferredWidth = Math.round(Math.max(360, Math.min(this.maxWidth, value.width)));
            this.layout();
          }
          break;
        case "ready": this.publish(); break;
        case "stop":
          this.notify(() => this.callbacks.stop());
          break;
        case "new": void this.createTab(DEFAULT_URL, false).catch(() => this.setStatus("Could not create tab")); break;
        case "select": if (typeof value === "number") this.selectTab(value); break;
        case "close": if (typeof value === "number") this.closeTab(value); break;
        case "navigate": {
          const url = browserAddress(value);
          if (!url) { this.setStatus("Cannot open this address"); break; }
          this.setStatus("");
          if (tab) void this.load(tab, url);
          else void this.createTab(url, false).catch(() => this.setStatus("Could not create tab"));
          break;
        }
        case "back": if (tab?.contents.navigationHistory.canGoBack()) tab.contents.navigationHistory.goBack(); break;
        case "forward": if (tab?.contents.navigationHistory.canGoForward()) tab.contents.navigationHistory.goForward(); break;
        case "reload": tab?.contents.reload(); break;
      }
    } catch { this.setStatus("Browser action could not be completed"); }
  };

  private async load(tab: Tab, url: string): Promise<void> {
    try { await tab.contents.loadURL(url); }
    catch { if (this.entries.has(tab.id)) this.setStatus("Page could not be loaded (or navigation was cancelled)"); }
  }
  private readonly onLayout = (): void => this.layout();
  private readonly onMainClosed = (): void => {
    if (this.disposed) return;
    this.cleanup();
    this.notify(() => this.callbacks.closed());
  };
  private readonly onDetachedClose = (event: Electron.Event): void => {
    if (this.disposed) return;
    if (this.dockWindow && !this.dockWindow.isDestroyed()) {
      event.preventDefault();
      this.move(true);
    } else {
      this.cleanup();
      this.notify(() => this.callbacks.closed());
    }
  };
  private getDetachedWindow(): BaseWindow {
    if (!this.detachedWindow) {
      this.detachedWindow = new BaseWindow({ width: 480, height: 850, minWidth: 360,
        minHeight: 240, show: false, title: "Brian Browser", autoHideMenuBar: true });
      this.detachedWindow.on("resize", this.onLayout);
      this.detachedWindow.contentView.on("bounds-changed", this.onLayout);
      this.detachedWindow.on("close", this.onDetachedClose);
    }
    return this.detachedWindow;
  }
  private move(docked: boolean): void {
    if (this.disposed || docked === this.docked || (docked && (!this.dockWindow || this.dockWindow.isDestroyed()))) return;
    const next = docked ? this.dockWindow! : this.getDetachedWindow();
    for (const view of [this.toolbar, ...[...this.entries.values()].map(tab => tab.view)]) {
      this.owner.contentView.removeChildView(view);
      next.contentView.addChildView(view);
    }
    this.owner = next;
    this.docked = docked;
    if (docked) this.detachedWindow?.hide();
    this.layout();
    this.owner.show();
    this.focusBrowser();
  }
  public publishDockLayout(): void {
    if (!this.dockWindow || this.dockWindow.isDestroyed() || !this.dockContents || this.dockContents.isDestroyed()) return;
    const [contentWidth] = this.dockWindow.getContentSize();
    // Pane mode never narrows the app: the browser sits inside the Chat pane.
    this.dockContents.send("embedded-browser:dock-layout", {
      reservedWidth: !this.disposed && this.docked && !this.slot ? this.panelWidth : 0, contentWidth,
    });
  }
  /** Keep the app's pane tab on the page this tab is showing: pinning it saves that URL (D7). */
  private announceUpdate(tab: Tab): void {
    if (!tab.announced || tab.contents.isDestroyed()) return;
    const url = validWebUrl(tab.contents.getURL());
    if (url) this.sendPane({ type: "tab-updated", chatKey: tab.chatKey, browserId: tab.handle, url, title: tab.contents.getTitle() || null });
  }
  /** Tell the app renderer about the browser's tabs (pane mode only). */
  private sendPane(payload:
    | { type: "tab-opened"; chatKey: string | null; browserId: string; url: string }
    | { type: "tab-updated"; chatKey: string | null; browserId: string; url: string; title: string | null }): void {
    if (!this.dockContents || this.dockContents.isDestroyed()) return;
    this.dockContents.send("embedded-browser:pane", payload);
  }
  /** Lay the toolbar and the open chat's selected tab into the pane slot (T7). */
  private slotLayout(slot: BrowserSlot): void {
    const rect = slot.rect && slot.rect.width > 0 && slot.rect.height > 0 ? slot.rect : null;
    this.collapsed = false;
    this.toolbar.setVisible(rect !== null);
    if (rect) {
      this.panelWidth = rect.width;
      this.toolbar.setBounds({ x: rect.x, y: rect.y, width: rect.width, height: Math.min(TOOLBAR_HEIGHT, rect.height) });
    }
    for (const tab of this.entries.values()) {
      tab.view.setVisible(rect !== null && tab.chatKey === slot.chatKey && tab.id === this.selected);
      // A hidden tab keeps its last viewport, so background automation still sees a page.
      if (rect) tab.view.setBounds({ x: rect.x, y: rect.y + TOOLBAR_HEIGHT, width: rect.width, height: Math.max(0, rect.height - TOOLBAR_HEIGHT) });
    }
    this.publishDockLayout();
    this.publish();
  }
  private layout(): void {
    if (this.disposed) return;
    if (this.slot && this.docked) { this.slotLayout(this.slot); return; }
    this.toolbar.setVisible(true);
    const [width, height] = this.owner.getContentSize();
    this.maxWidth = this.docked ? Math.max(360, width - 640) : width;
    this.collapsed = this.docked && (this.userCollapsed || width < 1000);
    this.panelWidth = this.docked ? (this.collapsed ? 56 : Math.min(this.maxWidth, this.preferredWidth)) : width;
    const x = this.docked ? Math.max(0, width - this.panelWidth) : 0;
    this.toolbar.setBounds({ x, y: 0, width: this.panelWidth, height });
    for (const tab of this.entries.values()) {
      tab.view.setVisible(!this.collapsed && tab.id === this.selected);
      // Collapsing hides the view, not its page layout. Keep a usable viewport
      // for background automation instead of squeezing the site into the rail.
      const pageWidth = this.collapsed ? Math.min(this.maxWidth, this.preferredWidth) : this.panelWidth;
      tab.view.setBounds({ x: x + 8, y: TOOLBAR_HEIGHT, width: Math.max(0, pageWidth - 8), height: Math.max(0, height - TOOLBAR_HEIGHT) });
    }
    this.publishDockLayout();
    this.publish();
  }
  private publish(): void {
    if (this.disposed || this.toolbar.webContents.isDestroyed()) return;
    this.toolbar.webContents.send(STATE, {
      status: this.status, profile: this.profileName, selected: this.selected, theme: this.theme,
      presentation: { mode: this.docked ? "docked" : "detached", collapsed: this.collapsed,
        panelWidth: this.panelWidth, minWidth: 360, maxWidth: this.maxWidth },
      tabs: [...this.entries.values()].filter(tab => !tab.contents.isDestroyed() && (!this.slot || tab.chatKey === this.slot.chatKey)).map(tab => ({
        id: tab.id, title: tab.contents.getTitle() || "New tab", url: tab.contents.getURL(),
        taskOwned: tab.taskOwned, back: tab.contents.navigationHistory.canGoBack(),
        forward: tab.contents.navigationHistory.canGoForward(),
      })),
    });
  }
  private removeTab(id: number): void {
    const tab = this.entries.get(id);
    if (!tab) return;
    this.entries.delete(id);
    if (this.selectedByChat.get(tab.chatKey) === id) this.selectedByChat.delete(tab.chatKey);
    if (!this.owner.isDestroyed()) this.owner.contentView.removeChildView(tab.view);
    if (this.selected === id) {
      this.selected = null;
      const next = [...this.entries.values()].find(other => !this.slot || other.chatKey === tab.chatKey)?.id;
      if (next !== undefined) this.selectTab(next);
    }
    this.publish();
    this.notify(() => this.callbacks.tabClosed(id));
    // The host lives until the user closes its last tab (T8).
    if (this.entries.size === 0) this.notify(() => this.callbacks.empty?.());
  }
  private notify(callback: () => void): void {
    // Controller errors (including accidentally async callbacks) must not escape Electron events.
    try { void Promise.resolve(callback()).catch(() => this.setStatus("Browser callback failed")); }
    catch { this.setStatus("Browser callback failed"); }
  }
  private cleanup(): void {
    this.disposed = true;
    this.files.dispose();
    this.publishDockLayout();
    this.dockWindow?.removeListener("resize", this.onLayout);
    this.dockContentView?.removeListener("bounds-changed", this.onLayout);
    this.dockWindow?.removeListener("closed", this.onMainClosed);
    this.dockContents?.removeListener("did-finish-load", this.onLayout);
    this.dockContents?.removeListener("dom-ready", this.onLayout);
    this.toolbar.webContents.session.removeListener("will-download", this.onDownload);
    if (!this.owner.isDestroyed()) {
      this.owner.contentView.removeChildView(this.toolbar);
      for (const tab of this.entries.values()) this.owner.contentView.removeChildView(tab.view);
    }
    if (!this.toolbar.webContents.isDestroyed()) this.toolbar.webContents.close({ waitForBeforeUnload: false });
    if (this.detachedWindow) {
      this.detachedWindow.removeListener("resize", this.onLayout);
      this.detachedWindow.contentView.removeListener("bounds-changed", this.onLayout);
      this.detachedWindow.removeListener("close", this.onDetachedClose);
      if (!this.detachedWindow.isDestroyed()) this.detachedWindow.destroy();
    }
    ipcMain.removeListener(COMMAND, this.onCommand);
    this.browsingSession.removeListener("will-download", this.onDownload);
    // Retain deny-by-default session policy even after the window closes.
    this.browsingSession.webRequest.onBeforeRequest(null);
    this.browsingSession.webRequest.onHeadersReceived(null);
    activeSessions.delete(this.browsingSession);
    const tabs = [...this.entries.values()];
    this.entries.clear();
    this.selected = null;
    for (const tab of tabs) if (!tab.contents.isDestroyed()) tab.contents.close({ waitForBeforeUnload: false });
  }
}

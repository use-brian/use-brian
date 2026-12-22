// @vitest-environment jsdom
import { getDockRecorderSessionId, InteractionSessionUnavailable, registerDockRecorderChatTarget, resetDockRecorderBridgeForTest, sendDockRecorderVoiceClip } from "../dock-recorder-bridge";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDockRecorder, type DockRecorderApi, type MeetingCaptureOutcome } from "../use-dock-recorder";
import type { RecorderEngine } from "../recorder-engine";
import { memorySpoolStore, type SpoolSessionMeta, type SpoolStore } from "../recorder-spool";
import type { LiveRecordingPage } from "@/lib/api/recordings";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({ desktopBridge: vi.fn(), createEngine: vi.fn(), interactionRequest: vi.fn(), startInteraction: vi.fn(), uploadVoiceClip: vi.fn(), store: null as SpoolStore | null }));
vi.mock("@/lib/live-interaction/api", () => ({ interactionRequest: mocks.interactionRequest }));
vi.mock("@/lib/live-interaction/capture", () => ({ startInteractionCapture: mocks.startInteraction }));
vi.mock("../recorder-engine", () => ({ createRecorderEngine: mocks.createEngine }));
vi.mock("../recorder-spool", async (original) => ({
  ...await original<typeof import("../recorder-spool")>(),
  openRecorderSpool: () => mocks.store!,
}));
vi.mock("../webm-duration", () => ({ patchRecordingBlob: async (blob: Blob) => blob }));
vi.mock("../voice-clip", () => ({ uploadVoiceClip: mocks.uploadVoiceClip }));
vi.mock("@/lib/desktop-auth-source", () => ({ desktopBridge: mocks.desktopBridge }));

const owner = { viewerId: "viewer-a", workspaceId: "workspace-1", applicationId: "native", apiOrigin: "https://api.example" };
vi.mock("@/lib/offline/application-write-authority", () => ({
  currentOfflineWriteAuthority: () => currentOwner,
  sameOfflineWriteAuthority: (a: unknown, b: unknown) => !!a && JSON.stringify(a) === JSON.stringify(b),
}));
let currentOwner = owner;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function makeEngine(durationMs = 180_000, liveWindowsDone?: Promise<void>) {
  const blob = new Blob(["captured audio"], { type: "audio/webm" });
  let id: string | null = null;
  let flush = Promise.resolve();
  const engine: RecorderEngine = {
    elapsedMs: () => durationMs, level: () => 0, includesSystemAudio: () => false,
    setInteractionEnabled: vi.fn(),
    capturesVideo: () => false, paused: () => false,
    pause: vi.fn(), resume: vi.fn(), cancel: vi.fn(),
    latch(store, meta) {
      id = meta.id;
      flush = store.createSession({ ...meta, mime: blob.type, elapsedMs: durationMs, chunkCount: 0, updatedAt: Date.now() })
        .then(() => store.appendChunk(meta.id, 0, blob, durationMs));
    },
    spoolSessionId: () => id,
    stop: vi.fn(async () => { await flush; return { blob, mime: blob.type, durationMs, liveWindowsDone }; }),
  };
  mocks.createEngine.mockResolvedValueOnce(engine);
  return engine;
}

let api: DockRecorderApi;
let root: Root;
let container: HTMLDivElement;
let options: Parameters<typeof useDockRecorder>[0];
function Harness() { api = useDockRecorder(options); return null; }
async function render() { await act(async () => root.render(<Harness />)); }
async function start() {
  await act(async () => { api.onPressStart(); api.onPressEnd(); });
  expect(api.phase.kind).toBe("latched");
}
async function stop() { await act(async () => api.stop()); }
const queued: MeetingCaptureOutcome = {
  outcome: "queued",
  recordingId: "recording-1",
  message: "Recording queued",
};

describe("[COMP:app-web/dock-recorder] non-blocking saves", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.store = memorySpoolStore();
    mocks.interactionRequest.mockResolvedValue({ available: false });
    options = {
      enabled: true, workspaceId: "workspace-1", assistantId: "assistant-1", captureNamePrefix: "Recording",
      sendVoiceClip: vi.fn().mockResolvedValue(true), onMeetingCapture: vi.fn().mockResolvedValue(queued),
    };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    resetDockRecorderBridgeForTest();
    currentOwner = owner;
    container.remove();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  it("does not let a cancelled preparation reset a newer arming attempt", async () => {
    const oldMicrophone = deferred<void>();
    const newerCapture = deferred<RecorderEngine>();
    const engine = makeEngine();
    mocks.createEngine.mockReset();
    mocks.createEngine.mockImplementationOnce(async (opts) => {
      await oldMicrophone.promise;
      await opts.beforeDisplayCapture();
      return engine;
    }).mockImplementationOnce(() => newerCapture.promise);
    const prepareDisplayCapture = vi.fn().mockResolvedValue(undefined);
    mocks.desktopBridge.mockReturnValue({ systemAudioCapture: true, prepareDisplayCapture });
    await render();
    act(() => api.setIncludeComputerAudio(true));
    await act(async () => { api.onPressStart(); api.onPressEnd(); });
    expect(api.phase.kind).toBe("arming");
    act(() => api.discard());
    await act(async () => { api.onPressStart(); api.onPressEnd(); });
    await act(async () => oldMicrophone.resolve());
    expect(api.phase.kind).toBe("arming");
    expect(api.notice).toBeNull();
    expect(prepareDisplayCapture).not.toHaveBeenCalled();
    await act(async () => newerCapture.resolve(engine));
    expect(api.phase.kind).toBe("latched");
  });

  it("keeps unavailable interaction off and records normally without starting an interaction session", async () => {
    const engine = makeEngine(); await render();
    expect(api.interactionAvailable).toBe(false);
    act(() => api.setInteractionEnabled(true));
    expect(api.interactionEnabled).toBe(false);
    await start(); await stop();
    expect(engine.stop).toHaveBeenCalledOnce();
    expect(mocks.startInteraction).not.toHaveBeenCalled();
  });

  it.each(["pending", "failed"])("uploads the full recording even when live windows are %s and interaction is disabled", async (state) => {
    const windows = deferred<void>();
    options.prepareLivePage = vi.fn().mockResolvedValue({ pageId: "page", sessionId: "live",
      title: "Meeting", notesHeadingId: "notes", markerBlockId: "marker" });
    makeEngine(180_000, windows.promise);
    await render(); act(() => api.setLivePageEnabled(true)); await start(); await stop();
    expect(api.interactionAvailable).toBe(false);
    expect(options.onMeetingCapture).toHaveBeenCalledWith(expect.any(File), expect.objectContaining({
      pageId: "page", sessionId: "live", liveWindowsDone: windows.promise,
    }));
    expect(api.phase.kind).toBe("idle");
    expect(api.savingCount).toBe(0);
    await act(async () => state === "failed" ? windows.reject(new Error("ASR unavailable")) : windows.resolve());
    expect(api.notice?.kind).toBe("queued");
  });

  it("leaves available interaction opt-in rather than changing ordinary recording", async () => {
    mocks.interactionRequest.mockResolvedValue({ available: true });
    makeEngine(); await render(); await start(); await stop();
    expect(api.interactionAvailable).toBe(true);
    expect(mocks.startInteraction).not.toHaveBeenCalled();
  });

  it("explains unsupported visible chats without creating a page or calling interaction backend", async () => {
    mocks.interactionRequest.mockResolvedValue({ available: true });
    options.ensureInteractionSession = vi.fn().mockRejectedValue(new InteractionSessionUnavailable());
    options.prepareLivePage = vi.fn();
    makeEngine(); await render();
    act(() => api.setInteractionEnabled(true));
    await act(async () => { api.onPressStart(); api.onPressEnd(); });
    expect(api.phase.kind).toBe("idle");
    expect(api.interactionStatus).toBe("unavailable");
    expect(options.prepareLivePage).not.toHaveBeenCalled();
    expect(mocks.startInteraction).not.toHaveBeenCalled();
  });

  it("binds interaction to the existing chat and disables triggers without stopping transcription", async () => {
    mocks.interactionRequest.mockResolvedValue({ available: true });
    const capture = { pause: vi.fn(), stop: vi.fn().mockResolvedValue(undefined) };
    mocks.startInteraction.mockResolvedValue(capture);
    const order: string[] = [];
    options.ensureInteractionSession = vi.fn(async () => { order.push("chat"); return "existing-chat"; });
    options.prepareLivePage = vi.fn(async () => { order.push("page"); return { pageId: "live-page", sessionId: "live-upload", title: "Meeting", notesHeadingId: "heading", markerBlockId: "marker" }; });
    const engine = makeEngine(); await render();
    act(() => api.setInteractionEnabled(true));
    expect(api.livePageEnabled).toBe(true);
    act(() => api.setLivePageEnabled(false)); expect(api.livePageEnabled).toBe(true);
    await start();
    expect(order).toEqual(["chat", "page"]);
    expect(options.prepareLivePage).toHaveBeenCalledWith(false);
    expect(mocks.startInteraction.mock.calls[0][0]).toEqual({ workspaceId: "workspace-1", assistantId: "assistant-1", pageId: "live-page", chatSessionId: "existing-chat" });
    expect(api.interactionStatus).toBe("listening");
    expect(api.interactionChatSessionId).toBe("existing-chat");
    await act(async () => api.pause()); expect(engine.pause).toHaveBeenCalledOnce();
    await act(async () => api.resume()); expect(engine.resume).toHaveBeenCalledOnce();
    await act(async () => api.setInteractionEnabled(false));
    expect(capture.stop).toHaveBeenCalledOnce();
    expect(mocks.startInteraction.mock.calls[0][2].aborted).toBe(true);
    expect(engine.setInteractionEnabled).toHaveBeenCalledWith(false);
    expect(api.interactionChatSessionId).toBeNull();
    expect(engine.stop).not.toHaveBeenCalled(); // durable recording continues
    await stop(); expect(engine.stop).toHaveBeenCalledOnce();
  });

  it("waits for session setup before uploading and clears triggers on disable", async () => {
    mocks.interactionRequest.mockResolvedValue({ available: true });
    const connecting = deferred<{ pause: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }>();
    mocks.startInteraction.mockReturnValue(connecting.promise);
    const page: LiveRecordingPage = { pageId: "p", sessionId: "s", title: "Meeting", notesHeadingId: "n", markerBlockId: "m" };
    options.ensureInteractionSession = vi.fn().mockResolvedValue("chat");
    options.prepareLivePage = vi.fn().mockResolvedValue(page);
    const markers: (string | undefined)[] = [];
    options.streamLiveWindow = vi.fn(async (_window, destination) => { markers.push(destination.interactionCaptureId); });
    makeEngine(); await render(); act(() => api.setInteractionEnabled(true)); await start();
    const window = { blob: new Blob(["audio"]), mime: "audio/webm", startMs: 0, endMs: 30_000 };
    const upload = mocks.createEngine.mock.calls[0][0].onLiveWindow;
    const uploading = upload(window);
    expect(markers).toEqual([]);
    const onStarted = mocks.startInteraction.mock.calls[0][3];
    act(() => onStarted("validated"));
    const capture = { pause: vi.fn(), stop: vi.fn().mockResolvedValue(undefined) };
    await act(async () => connecting.resolve(capture));
    await uploading;
    await act(async () => api.setInteractionEnabled(false));
    onStarted("stale");
    await upload(window);
    expect(markers).toEqual(["validated", undefined]);
    expect(capture.stop).toHaveBeenCalledOnce();
    await stop();
  });

  it("stops server interaction only after final windows drain without blocking local stop or clearing a newer capture", async () => {
    mocks.interactionRequest.mockResolvedValue({ available: true });
    options.ensureInteractionSession = vi.fn().mockResolvedValue("chat");
    options.prepareLivePage = vi.fn(async () => ({ pageId: crypto.randomUUID(), sessionId: crypto.randomUUID(), title: "Meeting", notesHeadingId: "n", markerBlockId: "m" }));
    const oldStop = vi.fn().mockResolvedValue(undefined); const newStop = vi.fn().mockResolvedValue(undefined);
    mocks.startInteraction.mockImplementationOnce(async (_binding, _gap, _signal, ready) => { ready("old"); return { captureId: "old", stop: oldStop }; })
      .mockImplementationOnce(async (_binding, _gap, _signal, ready) => { ready("new"); return { captureId: "new", stop: newStop }; });
    const uploads = deferred<void>();
    makeEngine(180_000, uploads.promise); makeEngine();
    await render(); act(() => api.setInteractionEnabled(true)); await start();
    expect(api.interactionCaptureId).toBe("old");
    await stop();
    expect(api.phase.kind).toBe("idle");
    expect(oldStop).not.toHaveBeenCalled();
    expect(options.onMeetingCapture).toHaveBeenCalledOnce(); // upload starts before live-window drain
    expect(mocks.startInteraction.mock.calls[0][2].aborted).toBe(false);
    await start(); expect(api.interactionCaptureId).toBe("new");
    await act(async () => uploads.resolve());
    expect(oldStop).toHaveBeenCalledOnce(); expect(newStop).not.toHaveBeenCalled();
    expect(api.phase.kind).toBe("latched"); expect(api.interactionCaptureId).toBe("new");
    await stop(); expect(newStop).toHaveBeenCalledOnce();
  });

  it("releases after the local flush, serializes saves, and never resets a newer capture", async () => {
    const first = deferred<MeetingCaptureOutcome>();
    const second = deferred<MeetingCaptureOutcome>();
    const upload = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    options.onMeetingCapture = upload;
    const a = makeEngine(); const b = makeEngine(); const c = makeEngine();
    const localFlush = deferred<Awaited<ReturnType<RecorderEngine["stop"]>>>();
    vi.mocked(a.stop).mockReturnValueOnce(localFlush.promise);
    await render(); await start(); await stop();
    expect(api.phase.kind).toBe("finishing");
    expect(upload).not.toHaveBeenCalled();
    await act(async () => localFlush.resolve({ blob: new Blob(["first"]), mime: "audio/webm", durationMs: 180_000 }));
    expect(api.phase.kind).toBe("idle");
    expect(api.savingCount).toBe(1);
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    await start(); await stop();
    expect(api.savingCount).toBe(2);
    expect(upload).toHaveBeenCalledTimes(1);
    await start();
    await act(async () => first.resolve(queued));
    expect(upload).toHaveBeenCalledTimes(2);
    expect(api.phase.kind).toBe("latched");
    expect(api.elapsedMs()).toBe(180_000);
    expect((await mocks.store!.listSessions()).map((s) => s.id)).toEqual([b.spoolSessionId(), c.spoolSessionId()]);
    await act(async () => second.resolve(queued));
    expect(api.savingCount).toBe(0);
    expect(api.phase.kind).toBe("latched");
    act(() => api.pause());
    expect(c.pause).toHaveBeenCalledTimes(1);
    expect(a.pause).not.toHaveBeenCalled();
  });

  it("keeps a queued transcription tracker visible when another capture starts", async () => {
    makeEngine();
    makeEngine();
    await render();
    await start();
    await stop();
    expect(api.notice).toEqual({
      kind: "queued",
      recordingId: "recording-1",
      text: "Recording queued",
    });

    await start();
    expect(api.phase.kind).toBe("latched");
    expect(api.notice).toEqual({
      kind: "queued",
      recordingId: "recording-1",
      text: "Recording queued",
    });
  });

  it.each(["cancelled", "failed", "throw"])("retains a %s save, hides pending recovery and continues the queue", async (outcome) => {
    const first = deferred<MeetingCaptureOutcome>();
    const upload = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(queued);
    options.onMeetingCapture = upload;
    const a = makeEngine(); makeEngine();
    await render(); await start(); await stop(); await start(); await stop();
    await act(async () => vi.advanceTimersByTimeAsync(35_000));
    expect(api.recovery).toEqual([]);
    await act(async () => {
      await api.saveRecovery(a.spoolSessionId()!);
      await api.discardRecovery(a.spoolSessionId()!);
    });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(await mocks.store!.listSessions()).toHaveLength(2);
    await act(async () => {
      if (outcome === "throw") first.reject(new Error("upload failed"));
      else first.resolve(outcome === "cancelled" ? { outcome } : { outcome: "failed", message: "Upload failed" });
    });
    expect(upload).toHaveBeenCalledTimes(2);
    expect(api.savingCount).toBe(0);
    expect(api.recovery.map((s) => s.id)).toEqual([a.spoolSessionId()]);
    expect(await mocks.store!.listSessions()).toHaveLength(1);
  });

  it.each(["session", "viewer", "plan", "page exit", "before upload", "unacknowledged", "rerender"])(
    "pins a short capture to the original Chat destination: %s", async change => {
      const voice = deferred<string>();
      mocks.uploadVoiceClip.mockReturnValue(voice.promise);
      const engine = makeEngine(30_000);
      const hidden = vi.fn().mockResolvedValue(true);
      const send = vi.fn().mockResolvedValue(change !== "unacknowledged");
      const other = vi.fn().mockResolvedValue(true);
      let session = "original";
      const target = { voiceDestination: {}, getSessionId: () => session, sendVoiceClip: send };
      const release = registerDockRecorderChatTarget(target);
      options.getSessionId = () => getDockRecorderSessionId(() => session);
      options.sendVoiceClip = id => sendDockRecorderVoiceClip(id, hidden);
      await render(); await start();
      if (change === "before upload") release();
      await stop();
      if (change === "before upload") expect(mocks.uploadVoiceClip).not.toHaveBeenCalled();
      else expect(mocks.uploadVoiceClip).toHaveBeenCalledWith(expect.any(File), "original", owner, expect.any(Function));
      if (change === "session") session = "other";
      if (change === "viewer") currentOwner = { ...owner, viewerId: "viewer-b" };
      if (change === "page exit") release();
      if (change === "plan") registerDockRecorderChatTarget({ ...target, voiceDestination: {}, sendVoiceClip: other });
      if (change === "rerender") { release(); registerDockRecorderChatTarget({ ...target }); }
      await act(async () => voice.resolve("voice-file"));
      expect(hidden).not.toHaveBeenCalled();
      expect(other).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(change === "rerender" || change === "unacknowledged" ? 1 : 0);
      expect((await mocks.store!.listSessions()).map(row => row.id)).toEqual(change === "rerender" ? [] : [engine.spoolSessionId()]);
    });

  it.each(["adopted", "replaced", "different session", "rejected", "changed viewer"])(
    "binds a fresh voice upload to the visible personal Chat: %s", async outcome => {
      const created = deferred<string>();
      const engine = makeEngine(30_000);
      const hidden = vi.fn(), send = vi.fn().mockResolvedValue(true);
      let session: string | undefined;
      const target = { voiceDestination: {}, getSessionId: () => session, sendVoiceClip: send,
        ensureInteractionSession: vi.fn(() => created.promise) };
      registerDockRecorderChatTarget(target);
      options.getSessionId = () => getDockRecorderSessionId(() => "hidden");
      options.sendVoiceClip = id => sendDockRecorderVoiceClip(id, hidden);
      mocks.uploadVoiceClip.mockResolvedValue("voice-file");
      await render(); await start(); await stop();
      expect(target.ensureInteractionSession).toHaveBeenCalledOnce();
      expect(mocks.uploadVoiceClip).not.toHaveBeenCalled();
      session = outcome === "different session" ? "other" : "created";
      if (outcome === "replaced") registerDockRecorderChatTarget({ ...target, voiceDestination: {} });
      if (outcome === "changed viewer") currentOwner = { ...owner, viewerId: "someone-else" };
      await act(async () => {
        if (outcome === "rejected") created.reject(new Error("occupied"));
        else created.resolve("created");
      });
      expect(hidden).not.toHaveBeenCalled();
      if (outcome === "adopted") {
        expect(mocks.uploadVoiceClip).toHaveBeenCalledWith(expect.any(File), "created", owner, expect.any(Function));
        expect(send).toHaveBeenCalledExactlyOnceWith("voice-file");
        expect(await mocks.store!.listSessions()).toHaveLength(0);
      } else {
        expect(mocks.uploadVoiceClip).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        expect((await mocks.store!.listSessions()).map(row => row.id)).toEqual([engine.spoolSessionId()]);
      }
    });

  it("also frees short voice capture without making it wait behind a meeting save", async () => {
    const meeting = deferred<MeetingCaptureOutcome>();
    const voice = deferred<string>();
    options.onMeetingCapture = vi.fn().mockReturnValue(meeting.promise);
    mocks.uploadVoiceClip.mockReturnValue(voice.promise);
    const a = makeEngine(); const b = makeEngine(30_000); makeEngine();
    await render(); await start(); await stop(); await start(); await stop();
    expect(api.phase.kind).toBe("idle");
    expect(mocks.uploadVoiceClip).toHaveBeenCalledTimes(1);
    expect(api.savingCount).toBe(2);
    await start();
    await act(async () => voice.resolve("voice-file-1"));
    expect(options.sendVoiceClip).toHaveBeenCalledWith("voice-file-1");
    expect(api.phase.kind).toBe("latched");
    expect(api.savingCount).toBe(1);
    expect((await mocks.store!.listSessions()).map((s) => s.id)).toContain(a.spoolSessionId());
    expect((await mocks.store!.listSessions()).map((s) => s.id)).not.toContain(b.spoolSessionId());
    await act(async () => meeting.resolve(queued));
  });

  it("pins live windows, queued saves and their callbacks to the original destination", async () => {
    const windowsDone = deferred<void>();
    const pages: LiveRecordingPage[] = ["a", "b"].map((id) => ({
      pageId: `page-${id}`, sessionId: `session-${id}`, title: "Meeting", notesHeadingId: "heading", markerBlockId: "marker",
    }));
    const originalUpload = vi.fn().mockResolvedValue(queued);
    const replacementUpload = vi.fn().mockResolvedValue(queued);
    options.onMeetingCapture = originalUpload;
    options.prepareLivePage = vi.fn().mockResolvedValueOnce(pages[0]).mockResolvedValueOnce(pages[1]);
    options.streamLiveWindow = vi.fn().mockResolvedValue(undefined);
    makeEngine(180_000, windowsDone.promise); makeEngine();
    await render(); act(() => api.setLivePageEnabled(true)); await start(); await stop();
    expect(api.phase.kind).toBe("idle");
    expect(originalUpload).toHaveBeenCalledOnce();
    options = { ...options, assistantId: "assistant-2", onMeetingCapture: replacementUpload };
    await render(); await start();
    const window = { blob: new Blob(["window"]), mime: "audio/webm", startMs: 0, endMs: 30_000 };
    await mocks.createEngine.mock.calls[0][0].onLiveWindow(window);
    expect(options.streamLiveWindow).toHaveBeenLastCalledWith(window, pages[0]);
    await act(async () => windowsDone.resolve());
    expect(originalUpload).toHaveBeenCalledWith(expect.any(File), expect.objectContaining({ pageId: "page-a", sessionId: "session-a", liveWindowsDone: windowsDone.promise }));
    expect(replacementUpload).not.toHaveBeenCalled();
    expect(api.phase.kind).toBe("latched");
    await stop();
    expect(replacementUpload).toHaveBeenCalledWith(expect.any(File), expect.objectContaining({ pageId: "page-b", sessionId: "session-b" }));
  });

  it("serializes recovery saves and blocks same-tick duplicate Save/Discard", async () => {
    const pending = deferred<MeetingCaptureOutcome>();
    options.onMeetingCapture = vi.fn().mockReturnValue(pending.promise);
    const meta: SpoolSessionMeta = { id: "recovery-1", owner: owner as any, workspaceId: "workspace-1", assistantId: "assistant-1", startedAt: 0, updatedAt: 0, elapsedMs: 180_000, chunkCount: 0, mime: "audio/webm" };
    await mocks.store!.createSession(meta);
    await render();
    let saving!: Promise<void>;
    await act(async () => {
      saving = api.saveRecovery(meta.id);
      await api.saveRecovery(meta.id);
      await api.discardRecovery(meta.id);
    });
    expect(options.onMeetingCapture).toHaveBeenCalledTimes(1);
    expect(api.recovery).toEqual([]);
    expect(await mocks.store!.listSessions()).toHaveLength(1);
    await act(async () => { pending.resolve({ outcome: "cancelled" }); await saving; });
    expect(api.recovery).toHaveLength(1);
    expect(api.savingCount).toBe(0);
  });
  it("restarts offline, then automatically transfers only authorized captures to their original destination", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const base: SpoolSessionMeta = { id: "authorized", owner: { ...owner } as any, autoUpload: true,
      workspaceId: "workspace-1", assistantId: "original-assistant", startedAt: 0, updatedAt: 0,
      elapsedMs: 180_000, chunkCount: 0, mime: "audio/webm" };
    for (const meta of [base, { ...base, id: "unfinished", autoUpload: false },
      { ...base, id: "other-account", owner: { ...owner, viewerId: "other" } as any },
      { ...base, id: "legacy", owner: undefined }]) {
      await mocks.store!.createSession(meta);
      await mocks.store!.appendChunk(meta.id, 0, new Blob([meta.id]), 180_000);
      await mocks.store!.createSession({ ...meta, chunkCount: 1 });
    }
    await render(); await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(options.onMeetingCapture).not.toHaveBeenCalled();
    act(() => root.unmount()); root = createRoot(container); await render();
    expect(api.recovery.map(row => row.id)).toEqual(["authorized", "unfinished"]);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event("online")));
    expect(options.onMeetingCapture).toHaveBeenCalledTimes(1);
    expect(options.onMeetingCapture).toHaveBeenCalledWith(expect.any(File), expect.objectContaining({
      recoveryId: "authorized", assistantId: "original-assistant",
    }));
    expect((await mocks.store!.listSessions()).map(row => row.id)).toEqual(["unfinished", "other-account", "legacy"]);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(options.onMeetingCapture).toHaveBeenCalledTimes(1);
  });

});

// @vitest-environment jsdom
/** [COMP:app-web/chat-surface] Mount the page, editor, registry, upload hook and recorder bridge together. */
import { act, StrictMode, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import { fakeTransport, settle, TURN_A, deferred } from "@/lib/chat/__tests__/conversation-fakes";
import { stashChatHandoff } from "@/lib/chat-handoff";
import { readChatDrafts } from "@/lib/chat-draft-recovery";
import { conversationAttachmentTray } from "@/lib/chat/conversation-attachments";
import { currentVoiceDestination, currentVoiceSessionCreator, sendDockRecorderVoiceClip } from "@/lib/recorder/dock-recorder-bridge";
import type { ComposerControls } from "@/components/doc/composer-controls";
import { ChatSurface } from "../chat-surface";

const ports = vi.hoisted(() => ({ viewer: "member", listeners: new Set<() => void>(), connected: true,
  authFetch: vi.fn(), upload: vi.fn(), router: { replace: vi.fn() }, rosterError: false, rosterReady: false,
  assistants: [{ id: "assistant", name: "Example", kind: "primary" }],
}));
vi.mock("next/navigation", () => ({ useRouter: () => ports.router, usePathname: () => location.pathname,
  useSearchParams: () => new URLSearchParams(location.search) }));
vi.mock("@/lib/user", async original => ({ ...await original<typeof import("@/lib/user")>(),
  getUserInfo: () => ({ id: ports.viewer }), subscribeUserInfo(fn: () => void) {
    ports.listeners.add(fn); return () => ports.listeners.delete(fn);
  } }));
vi.mock("@/lib/auth-fetch", () => ({ authFetch: ports.authFetch,
  getValidAccessToken: async () => `test.${btoa(JSON.stringify({ sub: ports.viewer }))}.test` }));
vi.mock("@/lib/chat-model", () => ({ useChatModelTier: () => ({ model: "standard", plan: "pro" }) }));
vi.mock("@/lib/use-coding-plan", () => ({ useCodingPlan: (_: string, viewer: string | null) => ({
  data: { enabled: !!viewer, connected: ports.connected },
}) }));
vi.mock("@/components/doc/composer-controls", () => ({ ComposerControls: (props: ComponentProps<typeof ComposerControls>) =>
  <div data-choice={props.customSelectedKey ?? "ordinary"}><button data-plan="ordinary" onClick={() => props.onCustomSelect?.(null)}>Standard</button>{props.customOptions?.map(option =>
    <button key={option.key} data-plan={option.key} onClick={() => props.onCustomSelect?.(option.key)}>{option.label}</button>)}</div> }));
vi.mock("@/components/context/mode-aware-context", () => ({ useCreationContext: () => ({ ready: true,
  teamId: null, projectId: null, snapshot: () => ({ contextGroupId: null, contextProjectId: null }), isCurrent: () => true }) }));
vi.mock("@/lib/chat-surface-data", () => ({ useChatSessionsData: () => ({ assistants: ports.assistants,
  assistantsLoaded: true, rosterConfirmed: true, refreshShared: vi.fn(), refreshChatRoster: vi.fn() }),
  useChatAssistantRoster: () => ({}), useChatSessionRoster: () => ({ error: ports.rosterError, data: ports.rosterReady ? { assistantId: "assistant", assistants: ports.assistants, members: [] } : undefined }),
  useCurrentChatSummary: () => null, promoteChatSession: vi.fn(), cacheCreatedChatSession: vi.fn(),
  writeTranscriptCache: vi.fn(), readCachedTranscript: () => null, fetchChatTranscript: async () => [],
}));
vi.mock("@/lib/api/context-scopes", () => ({ listContextProjects: async () => [], listContextTeams: async () => [] }));
vi.mock("@/lib/api/views", async original => ({ ...await original<typeof import("@/lib/api/views")>(), listWorkspaceAssistants: async () => ports.assistants }));
vi.mock("@/lib/api/goals", () => ({ listGoals: async () => [] }));
vi.mock("@/lib/api/sessions", async original => ({ ...await original<typeof import("@/lib/api/sessions")>(), getChatSessionSummary: async () => null }));
vi.mock("@/components/operator/operator-topbar", () => ({ OperatorTopbar: () => null }));
vi.mock("../chat-responsive-controls", () => ({ ChatContextBar: () => null, useChatVisibleViewport: () => null }));
vi.mock("../chat-retained-history-notice", () => ({ ChatRetainedHistoryNotice: () => null }));
vi.mock("../chat-side-pane", () => ({ ChatSidePane: () => null, ChatSidePaneToggle: () => null }));
vi.mock("../research-detail", () => ({ useSessionResearch: () => new Map() }));
vi.mock("@/components/workflow/routine-intake", () => ({ RoutineChatPickup: () => null }));
vi.mock("@/lib/use-chat-pane-pins", () => ({ useChatPanePins: () => ({ pins: [] }) }));

let root: Root, host: HTMLDivElement, net: ReturnType<typeof fakeTransport>;
const editor = () => host.querySelector<HTMLTextAreaElement>("[data-composer] textarea")!;
const choice = () => host.querySelector<HTMLElement>("[data-choice]")!.dataset.choice;
const select = (plan: string) => act(() => host.querySelector<HTMLButtonElement>(`[data-plan='${plan}']`)!.click());
const render = async () => act(async () => { root.render(<StrictMode><I18nProvider locale="en" dict={en}>
  <ChatSurface workspaceId="workspace" /></I18nProvider></StrictMode>); });
function type(text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor(), text);
    editor().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function send() {
  await act(async () => { editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await settle(2); });
}
async function frame(event: string, data: object) {
  await act(async () => { net.lastChat().sse.send(event, data); if (event === "done") net.lastChat().sse.close(); await settle(2); });
}
const tray = () => conversationAttachmentTray("workspace", { sessionId: "created" })!;
const staged = (recordingId: string) => ({ recordingId, title: "Meeting", durationSeconds: 12, surchargeCredits: 0 });
beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  history.replaceState(null, "", "/w/workspace/chat");
  ports.viewer = "member"; ports.connected = true; ports.rosterError = false; ports.rosterReady = false; ports.router.replace.mockReset();
  net = fakeTransport(); ports.authFetch.mockReset().mockImplementation(net.transport.authFetch);
  ports.upload.mockReset().mockImplementation(async (url: string) => Response.json(url.endsWith("/personal")
    ? { session: { id: "created" } } : { sessionId: "created", files: [{ id: "uploaded" }] }));
  vi.stubGlobal("fetch", ports.upload);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await render();
});
afterEach(() => {
  act(() => root.unmount()); host.remove();
  window.dispatchEvent(new Event("brian:local-data-cleared"));
  localStorage.clear(); sessionStorage.clear(); vi.unstubAllGlobals();
});

describe("private plan dispatch", () => {
  it("leaves workspace Token Plan routing to the standard tier picker", async () => {
    expect(host.querySelector('[data-plan="aliyun-token-plan"]')).toBeNull();
    type("Workspace turn"); await send();
    expect(net.lastChat().body.model).toBe("standard");
    expect(net.lastChat().body).not.toHaveProperty("codingPlanViewerId");
  });
  it.each(["qwen-coding-plan"])("keeps %s and the draft until a save, not a session frame", async plan => {
    select(plan); type("First"); await send();
    expect(net.lastChat().body).toMatchObject({ model: plan, codingPlanViewerId: "member", sessionAudience: "personal", message: "First" });
    await frame("session", { sessionId: "created", turnId: TURN_A }); await render();
    expect(location.search).toBe("?s=created"); expect(choice()).toBe(plan); expect(editor().value).toBe("First");
    await frame("user_message_saved", { id: "saved" }); expect(editor().value).toBe("");
    await frame("done", { turnId: TURN_A });
    type("Second"); await send();
    expect(net.chats).toHaveLength(2);
    expect(net.lastChat().body).toMatchObject({ model: plan, sessionId: "created", message: "Second" });
  });
  it("does not adopt a file uploaded under a different plan, even after switching back", async () => {
    select("qwen-coding-plan"); type("Keep this draft");
    const pending = deferred<Response>(); ports.upload.mockReturnValueOnce(pending.promise);
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["test"], "notes.txt", { type: "text/plain" })] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); await settle(); });
    expect(ports.upload).toHaveBeenCalledOnce();
    select("ordinary"); select("qwen-coding-plan");
    await act(async () => { pending.resolve(Response.json({ sessionId: "created", files: [{ id: "uploaded" }] })); await settle(); });
    expect(location.search).toBe(""); expect(editor().value).toBe("Keep this draft");
    expect(tray().occupied()).toBe(false); expect(net.chats).toHaveLength(0);
  });
  it("adopts the upload tray and clears only the submitted chips and text", async () => {
    select("qwen-coding-plan"); type("First");
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["test"], "notes.txt", { type: "text/plain" })] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); await settle(); }); await render();
    expect(location.search).toBe("?s=created"); expect(choice()).toBe("qwen-coding-plan");
    act(() => tray().setRecordings([staged("before")])); await send();
    expect(net.lastChat().body).toMatchObject({ model: "qwen-coding-plan", sessionId: "created", fileIds: ["uploaded"], attachedRecordingIds: ["before"] });
    type("Later"); act(() => { tray().setRecordings(rows => [...rows, staged("after")]);
      tray().update(rows => [...rows, { ...rows[0]!, fileId: "later", localId: "later" }]); });
    await frame("session", { sessionId: "created", turnId: TURN_A });
    await frame("user_message_saved", { id: "saved" });
    expect(editor().value).toBe("Later"); expect(tray().getRecordings().rows).toEqual([staged("after")]);
    expect(tray().getSnapshot().map(row => row.fileId)).toEqual(["later"]);
  });
  it.each(["ordinary", "qwen-coding-plan"])("keeps the %s short-clip target through session creation", async plan => {
    if (plan !== "ordinary") select(plan);
    const target = currentVoiceDestination();
    await act(async () => { expect(await currentVoiceSessionCreator()!()).toBe("created"); }); await render();
    expect(currentVoiceDestination()).toBe(target); expect(choice()).toBe(plan);
    let sent!: Promise<boolean>;
    await act(async () => { sent = sendDockRecorderVoiceClip("clip", vi.fn()); await settle(2); });
    expect(net.lastChat().body).toMatchObject({ sessionId: "created", model: plan === "ordinary" ? "standard" : plan, fileIds: ["clip"] });
    await frame("session", { sessionId: "created", turnId: TURN_A }); await frame("user_message_saved", { id: "saved" });
    await frame("done", { turnId: TURN_A }); expect(await sent).toBe(true);
  });
  it("refuses an occupied destination and a disconnected selection without falling back", async () => {
    select("qwen-coding-plan"); type("Private draft"); tray().setRecordings([staged("occupied")]);
    await act(async () => { await expect(currentVoiceSessionCreator()!()).rejects.toThrow("Chat changed"); });
    expect(location.search).toBe(""); expect(editor().value).toBe("Private draft");
    ports.connected = false; await render(); await send(); expect(net.chats).toHaveLength(0);
  });
  it("does not infer a private session from a personal URL and a ready assistant roster", async () => {
    ports.rosterReady = true;
    history.replaceState(null, "", "/w/workspace/chat?s=unknown&v=personal");
    await render();
    expect(host.querySelector('[data-plan="qwen-coding-plan"]')).toBeNull();
    expect(currentVoiceSessionCreator()).toBeUndefined();
    expect(net.chats).toHaveLength(0);
  });
  it("does not use the adopted assistant when the session roster is denied", async () => {
    select("qwen-coding-plan");
    await act(async () => { await currentVoiceSessionCreator()!(); });
    ports.rosterError = true; await render();
    type("Not authorized"); await send();
    expect(net.chats).toHaveLength(0); expect(editor().value).toBe("Not authorized");
  });
  it("rejects a pending voice destination even if the original model is reselected", async () => {
    select("qwen-coding-plan");
    const pending = deferred<Response>(); ports.upload.mockReturnValueOnce(pending.promise);
    let creation!: Promise<string>;
    await act(async () => { creation = currentVoiceSessionCreator()!(); await settle(2); });
    select("ordinary"); select("qwen-coding-plan");
    pending.resolve(Response.json({ session: { id: "created" } }));
    await expect(creation).rejects.toThrow("Chat changed");
    expect(location.search).toBe(""); expect(net.chats).toHaveLength(0);
  });
  it("stages a launcher handoff instead of auto-sending after resetting a subscription pane", async () => {
    select("qwen-coding-plan"); type("Previous draft");
    await act(async () => { stashChatHandoff({ workspaceId: "workspace", assistantId: "assistant", text: "Incoming",
      fileIds: ["file"], attachedRecordingIds: ["audio"], ts: Date.now() }); });
    expect(net.chats).toHaveLength(0); expect(editor().value).toBe("Incoming");
    expect(choice()).toBe("ordinary");
    expect(readChatDrafts("workspace", "member")).toMatchObject([{ text: "Previous draft" }]);
    select("qwen-coding-plan"); await send();
    expect(net.lastChat().body).toMatchObject({ model: "qwen-coding-plan", fileIds: ["file"], attachedRecordingIds: ["audio"] });
  });
  it("restores through the destination editor without overwriting the outgoing handoff", async () => {
    select("qwen-coding-plan"); type("Return here");
    await act(async () => { await currentVoiceSessionCreator()!(); }); await render();
    ports.rosterReady = true; await render();
    act(() => tray().setRecordings([staged("original")]));
    ports.router.replace.mockImplementationOnce((path: string) => history.replaceState(null, "", path));
    await act(async () => { stashChatHandoff({ workspaceId: "workspace", assistantId: "assistant", text: "Fresh", ts: Date.now() }); });
    await render(); expect(editor().value).toBe("Fresh");
    const restore = Array.from(host.querySelectorAll("details button")).find(b => b.textContent?.includes("Return here"))!;
    act(() => (restore as HTMLButtonElement).click()); await render();
    expect(editor().value).toBe("Return here"); expect(tray().getRecordings().rows).toEqual([staged("original")]);
    expect(net.chats).toHaveLength(0);
    history.replaceState(null, "", "/w/workspace/chat"); await render(); expect(editor().value).toBe("Fresh");
  });
  it("retires the old viewer's selection, editor and outstanding session creation", async () => {
    select("qwen-coding-plan"); type("Private draft");
    const pending = deferred<Response>(); ports.upload.mockReturnValueOnce(pending.promise);
    let creation!: Promise<string>;
    await act(async () => { creation = currentVoiceSessionCreator()!(); await settle(2); });
    await act(async () => { ports.viewer = "other"; ports.listeners.forEach(fn => fn()); });
    pending.resolve(Response.json({ session: { id: "created" } })); await expect(creation).rejects.toThrow();
    expect(choice()).toBe("ordinary"); expect(editor().value).toBe(""); expect(location.search).toBe("");
  });
});

// @vitest-environment jsdom
/**
 * [COMP:app-web/chat-sessions-cache] The Chat rail's cached data (instant
 * navigation, Phase 3 adoption of report E "Worst offenders" #2).
 *
 * Pins the four things the adoption exists for: (a) a warmed key paints the
 * rows on the FIRST frame with the fetch still pending (no skeleton, no
 * "Loading"); (b) a spine / same-tab stale mark repaints without a blank
 * frame; (c) a thread switch never shows the previous session's transcript;
 * (d) the IndexedDB tier is keyed by viewer, so two accounts on one device
 * never read each other's threads, and an authoritative denial evicts it.
 * Personal history starts independently of the roster (N7, no waterfall).
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const user = vi.hoisted(() => ({ id: "u1" as string | null }));
vi.mock("@/lib/user", () => ({
  getUserInfo: () => (user.id ? { id: user.id, name: "n", email: "e" } : null),
}));

const api = vi.hoisted(() => ({
  listWorkspaceAssistants: vi.fn(),
  listPersonalSessions: vi.fn(),
  fetchSessionMessages: vi.fn(),
  fetchMentionableRoster: vi.fn(),
  listWorkspaceSessions: vi.fn(),
}));
vi.mock("@/lib/api/views", () => ({
  listWorkspaceAssistants: (...args: unknown[]) => api.listWorkspaceAssistants(...args),
  getView: vi.fn(),
}));
vi.mock("@/lib/api/sessions", () => ({
  fetchMentionableRoster: (...args: unknown[]) => api.fetchMentionableRoster(...args),
  listPersonalSessions: (...args: unknown[]) => api.listPersonalSessions(...args),
  listWorkspaceSessions: (...args: unknown[]) => api.listWorkspaceSessions(...args),
  fetchSessionMessages: (...args: unknown[]) => api.fetchSessionMessages(...args),
}));
// The other warm targets import their SDKs; never called here.
vi.mock("@/lib/api/crm", () => ({ fetchCrmConfig: vi.fn() }));
vi.mock("@/lib/api/tasks", () => ({ fetchWorkspaceTasks: vi.fn() }));
vi.mock("@/lib/api/workflow", () => ({ listWorkflows: vi.fn() }));
vi.mock("@/lib/api/connectors", () => ({ fetchConnectorsList: vi.fn() }));

/** In-memory stand-in for the offline KV store. */
const idb = vi.hoisted(() => ({ store: new Map<string, unknown>() }));
vi.mock("@/lib/offline/idb", () => ({
  idbReadEntries: async (keys: readonly string[]) => JSON.parse(JSON.stringify(Object.fromEntries(keys.map(key => [key, idb.store.get(key) ?? null])))),
  idbUpdateEntries: async (keys: readonly string[], update: (values: Record<string, unknown>) => Record<string, unknown>) => {
    const values = JSON.parse(JSON.stringify(Object.fromEntries(keys.map(key => [key, idb.store.get(key) ?? null]))));
    for (const [key, value] of Object.entries(update(values))) { if (value === undefined) idb.store.delete(key); else idb.store.set(key, JSON.parse(JSON.stringify(value))); values[key] = value ?? null; }
    return values;
  },
  idbGet: async (key: string) => idb.store.get(key) ?? null,
  idbSet: async (key: string, value: unknown) => {
    idb.store.set(key, value);
  },
  idbDelete: async (key: string) => {
    idb.store.delete(key);
  },
  idbUpdate: async (key: string, update: (value: unknown) => unknown) => {
    const next = update(idb.store.get(key) ?? null); idb.store.set(key, next); return next;
  },
}));

import {
  chatRosterCacheKey,
  chatSessionsCacheKey,
  chatSharedSessionsCacheKey,
  chatArchivedSessionsCacheKey,
  chatTranscriptCacheKey,
} from "@/lib/surface-prefetch";
import {
  isSurfaceCacheStale,
  loadSurfaceCache,
  markSurfaceCacheStale,
  readSurfaceCache,
  resetSurfaceCache,
} from "@/lib/surface-cache";
import { LIVE_REFRESH_EVENT } from "@/lib/workspace-events";
import { applySpineEventToSurfaceCache } from "@/lib/surface-cache-invalidation";
import { dispatchChatSessionsRefresh } from "@/lib/chat-session-events";
import { captureChatListRead, chatHistoryScope, evictChatHistory, prepareChatHistoryRead } from "@/lib/offline/chat-history-cache";
import {
  cacheCreatedChatSession,
  warmChatTranscript,
  fetchChatTranscript,
  promoteChatSession,
  chatSessionsSnapshotKey,
  fetchPersonalChatSessions,
  isAuthoritativeRosterDenial,
  loadTranscriptCache,
  readCachedTranscript,
  useChatSessionRoster,
  useChatSessionsData,
  writeChatSessionsSnapshot,
  writeTranscriptCache,
  type ChatSessionsData,
} from "@/lib/chat-surface-data";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const never = () => new Promise<never>(() => {});

const ROSTER = [
  { id: "a1", name: "Brian", iconSeed: 0, kind: "primary" as const, appType: null },
];
const PERSONAL = [
  { id: "s1", title: "Quarterly plan", channelId: "c", lastActive: "2026-09-01T00:00:00.000Z", appOrigin: "chat", assistantId: "a1" },
];
const SHARED = [
  {
    id: "r1",
    title: "Launch room",
    channelId: "c",
    lastActive: "2026-09-01T00:00:00.000Z",
    appOrigin: "chat",
    assistantId: "a1",
    status: "idle",
    startedByUserId: "u9",
    startedByName: "Sam",
    startedByAvatarUrl: null,
  },
];

/** Render probe: paints the hook's state as text so a test can read it. */
function Probe({ onData }: { onData?: (data: ChatSessionsData) => void }) {
  const data = useChatSessionsData("w1");
  onData?.(data);
  return (
    <div>
      <span data-testid="personal">
        {data.personal === null ? "SKELETON" : data.personal.map((r) => r.title).join(",") || "EMPTY"}
      </span>
      <span data-testid="shared">
        {data.shared === null ? "SKELETON" : data.shared.map((r) => r.title).join(",") || "EMPTY"}
      </span>
      <span data-testid="assistants">{data.assistants.map((a) => a.name).join(",")}</span>
      <span data-testid="revalidating">{String(data.revalidating)}</span>
    </div>
  );
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(ui: React.ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(ui);
  });
}

const text = (id: string) =>
  container?.querySelector(`[data-testid="${id}"]`)?.textContent ?? "";

beforeEach(async () => {
  resetSurfaceCache();
  window.history.replaceState({}, "", "/");
  window.dispatchEvent(new Event("brian:local-data-cleared"));
  idb.store.clear();
  user.id = "u1";
  api.fetchSessionMessages.mockReset();
  api.listWorkspaceAssistants.mockReset();
  api.listPersonalSessions.mockReset();
  api.listWorkspaceSessions.mockReset();
  await captureChatListRead("w1");
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await settle();
  });
  resetSurfaceCache();
  vi.useRealTimers();
  container?.remove();
  root = null;
  container = null;
});

describe("[COMP:app-web/chat-sessions-cache] keys", () => {
  it("builds workspace-first, viewer-suffixed list keys and a per-session transcript key", () => {
    expect(new Set([{}, { contextGroupId: "one" }, { contextProjectId: "one" }].map(context => chatRosterCacheKey("w1", context))).size).toBe(3);
    expect(chatRosterCacheKey("w1", { audience: "workspace" })).not.toBe(chatRosterCacheKey("w1"));
    expect(chatRosterCacheKey("w1")).toMatch(/^chat-roster:w1:u1:/);
    expect(chatSessionsCacheKey("w1")).toMatch(/^chat-sessions:w1:u1:/);
    expect(chatSharedSessionsCacheKey("w1")).toMatch(/^chat-shared:w1:u1:/);
    const transcriptKey = chatTranscriptCacheKey("s1");
    expect(transcriptKey).toContain(":u1:");
    expect(transcriptKey).toMatch(/:s1$/);
    user.id = "u2";
    expect(chatSessionsCacheKey("w1")).not.toBe("chat-sessions:w1:u1");
    expect(chatTranscriptCacheKey("s1")).not.toBe(transcriptKey);
  });

  it("the sidebar panel and the surface both read the hook, and the hook builds its keys from the prefetch module", () => {
    const src = (rel: string) => readFileSync(resolve(process.cwd(), "src", rel), "utf8");
    const hook = src("lib/chat-surface-data.ts");
    expect(hook).toContain('from "@/lib/surface-prefetch"');
    // Code only: the module's prose names the keys in backticks.
    const code = hook.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/["'`]chat-(roster|sessions|shared|transcript):/);
    for (const rel of [
      "components/doc/sidebar-panels/chat-sidebar-panel.tsx",
      "components/chat-app/chat-surface.tsx",
    ]) {
      const source = src(rel);
      expect(source).toContain("useChatSessionsData(workspaceId)");
      // No private list fetch, no refetch listener of its own (N3).
      expect(source).not.toContain("listPersonalSessions(");
      expect(source).not.toContain("listWorkspaceSessions(");
      expect(source).not.toContain("addEventListener(CHAT_SESSIONS_REFRESH_EVENT");
    }
    // The panel's cold state is the skeleton, never the "Loading" sentence.
    const panel = src("components/doc/sidebar-panels/chat-sidebar-panel.tsx");
    expect(panel).not.toContain("t.loading");
    expect(panel).toContain("<RailRowsSkeleton");
  });
});

describe("[COMP:app-web/chat-sessions-cache] first paint and stale marks", () => {
  it("(a) paints personal, shared and roster rows from warmed keys while the fetch is still pending", async () => {
    await loadSurfaceCache(chatRosterCacheKey("w1"), async () => ROSTER);
    await loadSurfaceCache(chatSessionsCacheKey("w1"), async () => PERSONAL);
    await loadSurfaceCache(chatSharedSessionsCacheKey("w1"), async () => SHARED);
    api.listWorkspaceAssistants.mockImplementation(never);
    api.listPersonalSessions.mockImplementation(never);
    api.listWorkspaceSessions.mockImplementation(never);

    mount(<Probe />);

    expect(text("personal")).toBe("Quarterly plan");
    expect(text("shared")).toBe("Launch room");
    expect(text("assistants")).toBe("Brian");
    // Fresh keys: nothing refetches on mount.
    expect(api.listWorkspaceAssistants).not.toHaveBeenCalled();
    expect(api.listPersonalSessions).not.toHaveBeenCalled();
    expect(api.listWorkspaceSessions).not.toHaveBeenCalled();
  });

  it("(b) a spine `session` mark and the same-tab refresh signal repaint without a blank frame", async () => {
    await loadSurfaceCache(chatRosterCacheKey("w1"), async () => ROSTER);
    await loadSurfaceCache(chatSessionsCacheKey("w1"), async () => PERSONAL);
    await loadSurfaceCache(chatSharedSessionsCacheKey("w1"), async () => SHARED);
    let resolveShared: (rows: typeof SHARED) => void = () => {};
    api.listWorkspaceSessions.mockImplementation(
      () => new Promise<typeof SHARED>((r) => { resolveShared = r; }),
    );
    api.listPersonalSessions.mockResolvedValue(PERSONAL);
    mount(<Probe />);
    expect(text("shared")).toBe("Launch room");

    // The spine's session primitive marks both lists stale...
    act(() => {
      applySpineEventToSurfaceCache(LIVE_REFRESH_EVENT, { workspaceId: "w1" }, "w1");
    });
    await act(async () => {
      await settle();
    });
    // ...the rows stay painted while the refetch runs behind them...
    expect(text("shared")).toBe("Launch room");
    expect(text("revalidating")).toBe("true");
    expect(api.listWorkspaceSessions).toHaveBeenCalledTimes(1);
    // ...and the new rows land in place.
    await act(async () => {
      resolveShared([{ ...SHARED[0], title: "Launch room (renamed)" }]);
      await settle();
    });
    expect(text("shared")).toBe("Launch room (renamed)");

    // The same-tab signal (a rename, a settle) does the same through the hook.
    api.listWorkspaceSessions.mockImplementation(
      () => new Promise<typeof SHARED>((r) => { resolveShared = r; }),
    );
    act(() => {
      dispatchChatSessionsRefresh("w1");
    });
    expect(isSurfaceCacheStale(chatSessionsCacheKey("w1"))).toBe(true);
    expect(isSurfaceCacheStale(chatSharedSessionsCacheKey("w1"))).toBe(true);
    await act(async () => {
      await settle();
    });
    expect(text("shared")).toBe("Launch room (renamed)");
    expect(text("personal")).toBe("Quarterly plan");
    // A signal for ANOTHER workspace is ignored.
    await act(async () => {
      resolveShared(SHARED);
      await settle();
    });
    dispatchChatSessionsRefresh("w9");
    expect(isSurfaceCacheStale(chatSharedSessionsCacheKey("w1"))).toBe(false);
  });

  it("keeps the mounted rail's newest snapshot through memory expiry during a slow renewal", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    api.listWorkspaceAssistants.mockResolvedValue(ROSTER);
    api.listPersonalSessions.mockResolvedValue(PERSONAL);
    api.listWorkspaceSessions.mockResolvedValue(SHARED);
    let latest: ChatSessionsData | undefined;
    mount(<Probe onData={data => { latest = data; }} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(text("personal")).toBe("Quarterly plan");
    api.listWorkspaceAssistants.mockImplementation(never);
    api.listPersonalSessions.mockImplementation(never);
    api.listWorkspaceSessions.mockImplementation(never);
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(readSurfaceCache(chatSessionsCacheKey("w1")).data).toBeUndefined();
    expect(text("personal")).toBe("Quarterly plan");
    expect(text("shared")).toBe("Launch room");
    // A presentation fallback never extends the 24-hour offline boundary.
    await act(async () => { await vi.advanceTimersByTimeAsync(86_400_001); });
    expect(text("personal")).toBe("SKELETON");
    expect(text("shared")).toBe("SKELETON");
    // A known denial still removes the snapshot immediately.
    api.listWorkspaceSessions.mockResolvedValue(SHARED);
    api.listPersonalSessions.mockRejectedValue(new Error("chat_list_failed: 403"));
    api.listWorkspaceAssistants.mockRejectedValue(new Error("Failed to list workspace assistants: 403"));
    act(() => resetSurfaceCache());
    await act(async () => { await latest!.refresh(); await vi.advanceTimersByTimeAsync(0); });
    expect(text("personal")).toBe("SKELETON");
    expect(idb.store.has(chatSessionsSnapshotKey("u1", "w1"))).toBe(false);
  });

  it("publishes a confirmed personal chat before an older list request settles and reconciles on the next read", async () => {
    await loadSurfaceCache(chatRosterCacheKey("w1"), async () => ROSTER);
    await loadSurfaceCache(chatSessionsCacheKey("w1"), async () => PERSONAL);
    let finish!: (rows: typeof PERSONAL) => void;
    api.listPersonalSessions.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = loadSurfaceCache(chatSessionsCacheKey("w1"), () => fetchPersonalChatSessions("w1"));
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    const created = { ...PERSONAL[0], id: "s-new", title: "Newly submitted work" };
    cacheCreatedChatSession("w1", created, "personal");
    expect(readSurfaceCache<typeof PERSONAL>(chatSessionsCacheKey("w1")).data?.[0]).toEqual(created);
    finish(PERSONAL);
    await pending;
    expect(readSurfaceCache<typeof PERSONAL>(chatSessionsCacheKey("w1")).data?.map(row => row.id)).toEqual(["s-new", "s1"]);
    api.listPersonalSessions.mockResolvedValue([{ ...created, title: "Server title" }, ...PERSONAL]);
    await loadSurfaceCache(chatSessionsCacheKey("w1"), () => fetchPersonalChatSessions("w1"));
    expect(readSurfaceCache<typeof PERSONAL>(chatSessionsCacheKey("w1")).data?.[0].title).toBe("Server title");
  });

  it("seeds a cold in-flight personal read immediately and updates only the created room's group", async () => {
    await loadSurfaceCache(chatRosterCacheKey("w1"), async () => ROSTER);
    let finish!: (rows: typeof PERSONAL) => void;
    api.listPersonalSessions.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = loadSurfaceCache(chatSessionsCacheKey("w1"), () => fetchPersonalChatSessions("w1"));
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    const created = { ...PERSONAL[0], id: "s-new" };
    cacheCreatedChatSession("w1", created, "personal");
    expect(readSurfaceCache<typeof PERSONAL>(chatSessionsCacheKey("w1")).data).toEqual([created]);
    finish(PERSONAL);
    await pending;
    expect(readSurfaceCache<typeof PERSONAL>(chatSessionsCacheKey("w1")).data).toEqual([created, ...PERSONAL.map(row => ({ ...row, statusReadStartedAt: expect.any(Number) }))]);
    const room = { ...SHARED[0], contextProjectId: "project-1" };
    cacheCreatedChatSession("w1", room, "workspace");
    expect(readSurfaceCache(chatSharedSessionsCacheKey("w1")).data).toEqual([room]);
    expect(readSurfaceCache(chatSharedSessionsCacheKey("w1", "project-1")).data).toEqual([room]);
    expect(readSurfaceCache(chatSharedSessionsCacheKey("w1", null)).data).toBeUndefined();
    expect(readSurfaceCache(chatSharedSessionsCacheKey("w2")).data).toBeUndefined();
  });

  it("the personal fetcher needs no roster request or assistant IDs (N7)", async () => {
    await loadSurfaceCache(chatRosterCacheKey("w1"), async () => ROSTER);
    api.listPersonalSessions.mockResolvedValue(PERSONAL);
    await fetchPersonalChatSessions("w1");
    expect(api.listWorkspaceAssistants).not.toHaveBeenCalled();
    // The read carries the abort signal its last mounted holder can fire.
    expect(api.listPersonalSessions).toHaveBeenCalledWith({
      workspaceId: "w1",
      strict: true,
      signal: expect.any(AbortSignal),
    });
  });

  it("a cold mount paints both lists while the independent roster is still pending", async () => {
    let resolveRoster: (rows: typeof ROSTER) => void = () => {};
    api.listWorkspaceAssistants.mockImplementation(
      () => new Promise<typeof ROSTER>((r) => { resolveRoster = r; }),
    );
    api.listWorkspaceSessions.mockResolvedValue(SHARED);
    api.listPersonalSessions.mockResolvedValue(PERSONAL);
    mount(<Probe />);
    expect(text("personal")).toBe("SKELETON");
    await act(async () => {
      await settle();
    });
    // Both lists finish without waiting for the roster.
    expect(api.listWorkspaceAssistants).toHaveBeenCalledTimes(1);
    expect(api.listWorkspaceSessions).toHaveBeenCalledTimes(1);
    expect(text("shared")).toBe("Launch room");
    expect(text("personal")).toBe("Quarterly plan");
    await act(async () => {
      resolveRoster(ROSTER);
      await settle();
      await settle();
    });
    expect(api.listWorkspaceAssistants).toHaveBeenCalledTimes(1);
    // The read carries the abort signal its last mounted holder can fire.
    expect(api.listPersonalSessions).toHaveBeenCalledWith({
      workspaceId: "w1",
      strict: true,
      signal: expect.any(AbortSignal),
    });
    expect(text("personal")).toBe("Quarterly plan");
  });
});

describe("[COMP:app-web/chat-sessions-cache] list failures", () => {
  async function healthyLists() {
    api.listWorkspaceAssistants.mockResolvedValue(ROSTER);
    api.listPersonalSessions.mockResolvedValue(PERSONAL);
    api.listWorkspaceSessions.mockResolvedValue(SHARED);
    let latest: ChatSessionsData;
    mount(<Probe onData={(data) => { latest = data; }} />);
    await act(async () => { await settle(); await settle(); });
    return () => latest!;
  }

  it("loads independently authorized history even when the roster is unavailable", async () => {
    api.listWorkspaceAssistants.mockRejectedValue(new Error("Failed to list workspace assistants: 503"));
    api.listPersonalSessions.mockResolvedValue(PERSONAL);
    api.listWorkspaceSessions.mockResolvedValue(SHARED);
    mount(<Probe />);
    await act(async () => { await settle(); await settle(); });
    expect(text("personal")).toBe("Quarterly plan");
    expect(api.listPersonalSessions).toHaveBeenCalledTimes(1);
  });

  it("retains healthy rows and disk history after a failed list refresh", async () => {
    api.listWorkspaceAssistants.mockResolvedValue(ROSTER);
    api.listPersonalSessions.mockResolvedValue(PERSONAL);
    api.listWorkspaceSessions.mockResolvedValue(SHARED);
    let latest: ChatSessionsData | undefined;
    mount(<Probe onData={(data) => { latest = data; }} />);
    await act(async () => { await settle(); await settle(); });
    const snapshot = idb.store.get(chatSessionsSnapshotKey("u1", "w1"));
    const failure = new Error("chat_list_failed: 500");
    api.listPersonalSessions.mockRejectedValue(failure);
    await act(async () => { await latest!.refreshPersonal(); await settle(); });
    expect(text("personal")).toBe("Quarterly plan");
    expect(latest?.personalError).toBe(failure);
    expect(idb.store.get(chatSessionsSnapshotKey("u1", "w1"))).toBe(snapshot);
  });

  it("evicts a denied personal value so a later server failure cannot restore it", async () => {
    const latest = await healthyLists();
    api.listPersonalSessions.mockRejectedValue(new Error("chat_list_failed: 403"));
    await act(async () => { await latest().refreshPersonal(); await settle(); });
    expect(latest().personal).toBeNull();
    expect(readSurfaceCache(chatSessionsCacheKey("w1")).data).toBeUndefined();
    api.listPersonalSessions.mockRejectedValue(new Error("chat_list_failed: 500"));
    await act(async () => { await latest().refresh(); await settle(); });
    expect(latest().personal).toBeNull();
    expect(text("personal")).not.toBe("Quarterly plan");
  });

  it("keeps independently current personal history available when only the shared list is denied", async () => {
    const latest = await healthyLists();
    api.listWorkspaceSessions.mockRejectedValue(new Error("chat_list_failed: 403"));
    await act(async () => { await latest().refreshShared(); await settle(); });
    expect(latest().personal).toMatchObject(PERSONAL);
    expect(latest().personalError).toBeUndefined();
    expect(latest().shared).toBeNull();
    expect(readSurfaceCache(chatSharedSessionsCacheKey("w1")).data).toBeUndefined();
  });

  it("cannot restore denied history when only the roster recovers", async () => {
    const latest = await healthyLists();
    api.listWorkspaceAssistants.mockRejectedValue(new Error("Failed to list workspace assistants: 403"));
    api.listPersonalSessions.mockRejectedValue(new Error("chat_list_failed: 500"));
    api.listWorkspaceSessions.mockRejectedValue(new Error("chat_list_failed: 500"));
    await act(async () => { await latest().refresh(); await settle(); await settle(); });
    expect(latest().personal).toBeNull();
    expect(latest().shared).toBeNull();
    api.listWorkspaceAssistants.mockResolvedValue(ROSTER);
    await act(async () => { await latest().refresh(); await settle(); });
    expect(latest().personal).toBeNull();
    expect(latest().shared).toBeNull();
  });

  it("does not hydrate history outside the existing offline authority window", async () => {
    await writeChatSessionsSnapshot("u1", "w1", { personal: PERSONAL, shared: SHARED });
    const stored = idb.store.get(chatSessionsSnapshotKey("u1", "w1")) as { updatedAt: number };
    stored.updatedAt = Date.now() - 24 * 60 * 60_000 - 1;
    api.listWorkspaceAssistants.mockImplementation(never);
    api.listPersonalSessions.mockImplementation(never);
    api.listWorkspaceSessions.mockImplementation(never);
    mount(<Probe />);
    await act(async () => { await settle(); });
    expect(text("personal")).toBe("SKELETON");
    expect(text("shared")).toBe("SKELETON");
  });
});

describe("[COMP:app-web/chat-sessions-cache] transcripts", () => {
  it("(c) a thread switch reads the target session's own key, so the previous thread's rows never paint", async () => {
    const rowsA = [{ id: "m1", role: "user", text: "hello from s1", timestamp: new Date() }];
    // A cold seed lands on the next tick (it goes through the loader).
    writeTranscriptCache("s1", rowsA);
    await settle();
    expect(readCachedTranscript("s1")).toEqual(rowsA);
    // Switching to s2 finds nothing under s2 - not s1's rows.
    expect(readCachedTranscript("s2")).toBeUndefined();
    const rowsB = [{ id: "m2", role: "assistant", text: "s2 reply", timestamp: new Date() }];
    await loadTranscriptCache("s2", async () => rowsB);
    expect(readCachedTranscript("s2")).toEqual(rowsB);
    expect(readCachedTranscript("s1")).toEqual(rowsA);
    // The surface's hydrate effect clears the pane on a cold session and paints
    // the cached rows on a warm one, in that order, before it fetches.
    const surface = readFileSync(
      resolve(process.cwd(), "src/components/chat-app/chat-surface.tsx"),
      "utf8",
    );
    expect(surface).toMatch(
      /readCachedTranscript<SurfaceMessage>\(activeSessionId\);\s*if \(!holding\) chat\.loadMessages\(cached \?\? \[\]\);\s*setTranscriptCold\(!holding && !cached\);/,
    );
  });

  it("write-through patches a cached transcript and seeds a cold one; a forced load bypasses the dedupe", async () => {
    const first = [{ id: "m1", text: "a" }];
    writeTranscriptCache("s3", first);
    await settle();
    expect(readCachedTranscript("s3")).toEqual(first);
    // A warm slot patches synchronously.
    const second = [{ id: "m1", text: "a" }, { id: "m2", text: "b" }];
    writeTranscriptCache("s3", second);
    expect(readCachedTranscript("s3")).toEqual(second);
    const fetcher = vi.fn(async () => [{ id: "m3", text: "settled" }]);
    const rows = await loadTranscriptCache("s3", fetcher, { force: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(rows).toEqual([{ id: "m3", text: "settled" }]);
    expect(readSurfaceCache(chatTranscriptCacheKey("s3")).data).toEqual(rows);
  });
});

describe("[COMP:app-web/chat-sessions-cache] IndexedDB tier", () => {
  it("persists a committed denial for the original workspace without clearing the newly open transcript", async () => {
    const originalWorkspace = "11111111-1111-4111-8111-111111111111";
    const nextWorkspace = "22222222-2222-4222-8222-222222222222";
    window.history.replaceState({}, "", `/w/${originalWorkspace}/chat`);
    await writeChatSessionsSnapshot("u1", originalWorkspace, { personal: PERSONAL, shared: SHARED });
    const owner = chatHistoryScope("s1");
    await prepareChatHistoryRead(owner);
    window.history.replaceState({}, "", `/w/${nextWorkspace}/chat`);
    const next = [{ id: "new", role: "assistant", text: "Current transcript" }];
    writeTranscriptCache("s2", next);
    await evictChatHistory(owner, "s1", true);
    expect(readCachedTranscript("s2")).toEqual(next);
    const stored = idb.store.get(chatSessionsSnapshotKey("u1", originalWorkspace)) as { value: { personal: typeof PERSONAL; shared: typeof SHARED } };
    expect(stored.value.personal.map(row => row.id)).not.toContain("s1");
    expect(stored.value.shared.map(row => row.id)).toEqual(SHARED.map(row => row.id));
  });

  it("evicts only a denied session's retained title across list variants and fences an older success", async () => {
    window.history.replaceState({}, "", "/w/11111111-1111-4111-8111-111111111111/chat");
    const other = { ...PERSONAL[0], id: "s2", title: "Still authorized" };
    const shared = { ...SHARED[0], id: "s1", title: PERSONAL[0].title };
    const keys = [chatSessionsCacheKey("11111111-1111-4111-8111-111111111111"), chatSharedSessionsCacheKey("11111111-1111-4111-8111-111111111111"),
      chatSharedSessionsCacheKey("11111111-1111-4111-8111-111111111111", "project"), chatArchivedSessionsCacheKey("11111111-1111-4111-8111-111111111111", "personal")];
    for (const key of keys) await loadSurfaceCache(key, async () => [PERSONAL[0], other]);
    const before = readSurfaceCache(chatSessionsCacheKey("11111111-1111-4111-8111-111111111111")).updatedAt;
    const syncedAt = Date.now() - 1000;
    await writeChatSessionsSnapshot("u1", "11111111-1111-4111-8111-111111111111", { personal: [PERSONAL[0], other], shared: [shared, SHARED[0]] }, syncedAt);
    let release!: (rows: typeof PERSONAL) => void;
    api.listPersonalSessions.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const older = fetchPersonalChatSessions("11111111-1111-4111-8111-111111111111");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await evictChatHistory(chatHistoryScope("s1"), "s1");
    for (const key of keys) expect(readSurfaceCache<Array<{ id: string }>>(key).data?.map(row => row.id)).toEqual(["s2"]);
    expect(readSurfaceCache(chatSessionsCacheKey("11111111-1111-4111-8111-111111111111")).updatedAt).toBe(before);
    const stored = idb.store.get(chatSessionsSnapshotKey("u1", "11111111-1111-4111-8111-111111111111")) as { updatedAt: number; value: { personal: typeof PERSONAL; shared: typeof SHARED } };
    expect(stored.updatedAt).toBe(syncedAt);
    expect(stored.value.personal.map(row => row.id)).toEqual(["s2"]);
    expect(stored.value.shared.map(row => row.id)).toEqual(["r1"]);
    release([PERSONAL[0], other]);
    expect((await older).map(row => row.id)).toEqual(["s2"]);
    // An old state snapshot being flushed to disk is not a new admission.
    await writeChatSessionsSnapshot("u1", "11111111-1111-4111-8111-111111111111", { personal: [PERSONAL[0], other], shared: SHARED }, syncedAt);
    expect((idb.store.get(chatSessionsSnapshotKey("u1", "11111111-1111-4111-8111-111111111111")) as typeof stored).value.personal.map(row => row.id)).toEqual(["s2"]);
    api.listPersonalSessions.mockResolvedValue([{ ...PERSONAL[0], title: "Freshly admitted" }, other]);
    expect((await fetchPersonalChatSessions("11111111-1111-4111-8111-111111111111")).map(row => row.title)).toEqual(["Freshly admitted", "Still authorized"]);
  });

  it("(d) hydrates the rail from the viewer's own snapshot while the network is pending, and never another viewer's", async () => {
    expect(chatSessionsSnapshotKey("u1", "w1")).not.toBe(chatSessionsSnapshotKey("u2", "w1"));
    await writeChatSessionsSnapshot("u1", "w1", { personal: PERSONAL, shared: SHARED });
    api.listWorkspaceAssistants.mockImplementation(never);
    api.listPersonalSessions.mockImplementation(never);
    api.listWorkspaceSessions.mockImplementation(never);

    // Another account on the same device: nothing to paint.
    user.id = "u2";
    mount(<Probe />);
    await act(async () => {
      await settle();
    });
    expect(text("personal")).toBe("SKELETON");
    expect(text("shared")).toBe("SKELETON");
    act(() => {
      root?.unmount();
    });
    container?.remove();

    // The viewer who wrote it: the last-known rail paints before the network.
    user.id = "u1";
    mount(<Probe />);
    await act(async () => {
      await settle();
    });
    expect(text("personal")).toBe("Quarterly plan");
    expect(text("shared")).toBe("Launch room");
  });

  it("writes the snapshot once both lists have landed, and an authoritative roster denial evicts it", async () => {
    api.listWorkspaceAssistants.mockResolvedValue(ROSTER);
    api.listPersonalSessions.mockResolvedValue(PERSONAL);
    api.listWorkspaceSessions.mockResolvedValue(SHARED);
    mount(<Probe />);
    await act(async () => {
      await settle();
      await settle();
    });
    expect(idb.store.has(chatSessionsSnapshotKey("u1", "w1"))).toBe(true);
    act(() => {
      root?.unmount();
    });
    container?.remove();

    resetSurfaceCache();
    api.listWorkspaceAssistants.mockRejectedValue(
      new Error("Failed to list workspace assistants: 403"),
    );
    api.listPersonalSessions.mockResolvedValue([]);
    api.listWorkspaceSessions.mockResolvedValue([]);
    mount(<Probe />);
    await act(async () => {
      await settle();
      await settle();
    });
    expect(idb.store.has(chatSessionsSnapshotKey("u1", "w1"))).toBe(false);
  });

  it("drops the painted session roster on a denied revalidation", async () => {
    const key = `${chatRosterCacheKey("w1")}:room:r1`;
    await loadSurfaceCache(key, async () => ({ assistantId: ROSTER[0].id, assistants: ROSTER, members: [] }));
    function Room() {
      const roster = useChatSessionRoster("w1", "r1");
      return <span data-testid="voices">{roster.data?.assistants.map(row => row.name).join(",")}</span>;
    }
    api.fetchMentionableRoster.mockRejectedValueOnce(Object.assign(new Error("session_access_denied"), { status: 403 }));
    mount(<Room />);
    expect(text("voices")).toBe("Brian");
    await act(async () => { markSurfaceCacheStale(key); await settle(); });
    expect(api.fetchMentionableRoster).toHaveBeenCalledWith("w1", "r1");
    expect(text("voices")).toBe("");
    expect(readSurfaceCache(key).data).toBeUndefined();
  });

  it("treats only 401 / 403 / 404 on the roster as authoritative", () => {
    expect(isAuthoritativeRosterDenial(new Error("Failed to list workspace assistants: 403"))).toBe(true);
    expect(isAuthoritativeRosterDenial(new Error("Failed to list workspace assistants: 404"))).toBe(true);
    expect(isAuthoritativeRosterDenial(new Error("Failed to list workspace assistants: 500"))).toBe(false);
    expect(isAuthoritativeRosterDenial(new TypeError("Failed to fetch"))).toBe(false);
    expect(isAuthoritativeRosterDenial(undefined)).toBe(false);
  });

  it("a stale mark keeps the rows (the spine never blanks the rail)", async () => {
    await loadSurfaceCache(chatSessionsCacheKey("w1"), async () => PERSONAL);
    markSurfaceCacheStale(`chat-sessions:w1`);
    expect(isSurfaceCacheStale(chatSessionsCacheKey("w1"))).toBe(true);
    expect(readSurfaceCache(chatSessionsCacheKey("w1")).data).toEqual(PERSONAL);
  });
});


describe("[COMP:app-web/chat-sessions-cache] immediate send recency", () => {
  const older = { ...PERSONAL[0], id: "older", title: "Older", lastActive: "2026-01-01T00:00:00.000Z" };
  const newer = { ...PERSONAL[0], id: "newer", title: "Newer", lastActive: "2026-02-01T00:00:00.000Z" };
  it("promotes a mounted row before any response, survives a stale read, and rolls back a rejected send", async () => {
    await loadSurfaceCache(chatSessionsCacheKey("w1"), async () => [newer, older]);
    await loadSurfaceCache(chatRosterCacheKey("w1"), async () => ROSTER);
    await loadSurfaceCache(chatSharedSessionsCacheKey("w1"), async () => []);
    mount(<Probe />);
    let resolveRead!: (rows: typeof PERSONAL) => void;
    api.listPersonalSessions.mockImplementation(() => new Promise(resolve => { resolveRead = resolve; }));
    const staleRead = fetchPersonalChatSessions("w1");
    let rollback!: () => void;
    act(() => { rollback = promoteChatSession("w1", "older"); });
    expect(text("personal")).toBe("Older,Newer");
    await vi.waitFor(() => expect(resolveRead).toBeTypeOf("function"));
    resolveRead([newer, older]);
    expect((await staleRead).map(row => row.id)).toEqual(["older", "newer"]);
    act(() => rollback());
    expect(text("personal")).toBe("Newer,Older");
  });

  it("promotes a Project-only cached chat without inventing an unscoped list", async () => {
    const key = chatSharedSessionsCacheKey("w1", "project-only");
    await loadSurfaceCache(key, async () => [newer, older]);
    promoteChatSession("w1", older.id, "project-only");
    expect(readSurfaceCache<typeof PERSONAL>(key).data?.[0].id).toBe(older.id);
    expect(readSurfaceCache(chatSharedSessionsCacheKey("w1")).data).toBeUndefined();
  });

  it("patches shared Project folders and cannot let an old rollback undo a newer send", async () => {
    const projectRow = { ...SHARED[0], contextProjectId: "project-1" };
    const keys = [chatSharedSessionsCacheKey("w1"), chatSharedSessionsCacheKey("w1", "project-1")];
    for (const key of keys) await loadSurfaceCache(key, async () => [newer, projectRow]);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
    const rollback = promoteChatSession("w1", projectRow.id);
    for (const key of keys) expect(readSurfaceCache<typeof PERSONAL>(key).data?.[0].id).toBe(projectRow.id);
    vi.advanceTimersByTime(1);
    promoteChatSession("w1", projectRow.id);
    rollback();
    for (const key of keys) expect(readSurfaceCache<typeof PERSONAL>(key).data?.[0].lastActive).toBe("2026-11-01T00:00:00.001Z");
    expect(readSurfaceCache(chatSessionsCacheKey("w2")).data).toBeUndefined();
  });
});


describe("[COMP:app-web/chat-sessions-cache] saved-history send feedback", () => {
  it("promotes the displayed disk row immediately with no memory slot and renewals pending", async () => {
    const older = { ...PERSONAL[0], id: "disk-older", title: "Disk older", lastActive: "2026-01-01T00:00:00.000Z" };
    const newer = { ...PERSONAL[0], id: "disk-newer", title: "Disk newer", lastActive: "2026-02-01T00:00:00.000Z" };
    await writeChatSessionsSnapshot("u1", "w1", { personal: [newer, older], shared: [] });
    api.listWorkspaceAssistants.mockImplementation(never);
    api.listPersonalSessions.mockImplementation(never);
    api.listWorkspaceSessions.mockImplementation(never);
    mount(<Probe />);
    await act(async () => { await settle(); });
    expect(text("personal")).toBe("Disk newer,Disk older");
    expect(readSurfaceCache(chatSessionsCacheKey("w1")).data).toBeUndefined();
    let rollback!: () => void;
    act(() => { rollback = promoteChatSession("w1", older.id); });
    expect(text("personal")).toBe("Disk older,Disk newer");
    // A local interaction grants neither a new list nor a new content lease.
    expect(readSurfaceCache(chatSessionsCacheKey("w1")).data).toBeUndefined();
    act(() => rollback());
    expect(text("personal")).toBe("Disk newer,Disk older");
  });
});


describe("[COMP:app-web/chat-sessions-cache] bounded transcript intent", () => {
  it("consumes the pending hover read without a second request", async () => {
    let resolve!: (rows: never[]) => void;
    api.fetchSessionMessages.mockReturnValue(new Promise<never[]>(done => { resolve = done; }));
    warmChatTranscript("intent-a");
    warmChatTranscript("intent-a");
    const controller = new AbortController();
    const result = fetchChatTranscript("intent-a", { signal: controller.signal });
    expect(api.fetchSessionMessages).toHaveBeenCalledTimes(1);
    const transport = api.fetchSessionMessages.mock.calls[0][1].signal as AbortSignal;
    expect(transport.aborted).toBe(false);
    resolve([]);
    expect(await result).toEqual([]);
    // Consumption is one-shot; the next visit performs current admission.
    await fetchChatTranscript("intent-a", { signal: controller.signal });
    expect(api.fetchSessionMessages).toHaveBeenCalledTimes(2);
  });

  it("uses a completed intent immediately without aborting its transport", async () => {
    const rows = [{ id: "message-a" }];
    api.fetchSessionMessages.mockResolvedValue(rows);
    warmChatTranscript("intent-a");
    await Promise.resolve();
    expect(await fetchChatTranscript("intent-a", { signal: new AbortController().signal })).toBe(rows);
    expect(api.fetchSessionMessages).toHaveBeenCalledTimes(1);
    expect(api.fetchSessionMessages.mock.calls[0][1].signal.aborted).toBe(false);
  });

  it("cancels obsolete speculative work and the consumed visit's transport", async () => {
    api.fetchSessionMessages.mockReturnValue(never());
    warmChatTranscript("intent-a");
    const first = api.fetchSessionMessages.mock.calls[0][1].signal as AbortSignal;
    warmChatTranscript("intent-b");
    expect(first.aborted).toBe(true);
    const second = api.fetchSessionMessages.mock.calls[1][1].signal as AbortSignal;
    const visit = new AbortController();
    void fetchChatTranscript("intent-b", { signal: visit.signal });
    expect(second.aborted).toBe(false);
    visit.abort();
    expect(second.aborted).toBe(true);
  });

  it("expires intent from request start and skips warmed transcript revisits", async () => {
    vi.useFakeTimers();
    try {
      api.fetchSessionMessages.mockReturnValue(never());
      warmChatTranscript("intent-a");
      const signal = api.fetchSessionMessages.mock.calls[0][1].signal as AbortSignal;
      vi.advanceTimersByTime(10_001);
      expect(signal.aborted).toBe(true);
      void fetchChatTranscript("intent-a", { signal: new AbortController().signal });
      expect(api.fetchSessionMessages).toHaveBeenCalledTimes(2);
      writeTranscriptCache("intent-cached", []);
      await Promise.resolve();
      warmChatTranscript("intent-cached");
      expect(api.fetchSessionMessages).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("forces a post-turn read and never reuses another viewer's intent", async () => {
    api.fetchSessionMessages.mockResolvedValue([]);
    warmChatTranscript("intent-a");
    const signal = api.fetchSessionMessages.mock.calls[0][1].signal as AbortSignal;
    await fetchChatTranscript("intent-a", { force: true, signal: new AbortController().signal });
    expect(signal.aborted).toBe(true);
    expect(api.fetchSessionMessages).toHaveBeenCalledTimes(2);
    warmChatTranscript("intent-a");
    user.id = "another-viewer";
    await fetchChatTranscript("intent-a", { signal: new AbortController().signal });
    expect(api.fetchSessionMessages).toHaveBeenCalledTimes(4);
  });

  it("retries a failed warm and preserves denial on an already consumed read", async () => {
    api.fetchSessionMessages.mockRejectedValueOnce(new Error("chat_history_failed: 403")).mockResolvedValue([]);
    warmChatTranscript("intent-a");
    await Promise.resolve();
    await fetchChatTranscript("intent-a", { signal: new AbortController().signal });
    expect(api.fetchSessionMessages).toHaveBeenCalledTimes(2);
    let reject!: (error: Error) => void;
    api.fetchSessionMessages.mockReturnValue(new Promise((_resolve, fail) => { reject = fail; }));
    warmChatTranscript("intent-b");
    const result = fetchChatTranscript("intent-b", { signal: new AbortController().signal });
    reject(new Error("chat_history_failed: 403"));
    await expect(result).rejects.toThrow("chat_history_failed: 403");
  });
});

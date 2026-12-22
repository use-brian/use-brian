// @vitest-environment jsdom
/** [COMP:app-web/models-settings] Only committed, viewer-specific booleans may reach Chat. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n/client";
import type { Dictionary } from "@/lib/i18n/dictionaries";
import { en } from "@/lib/i18n/dictionaries/en";
import { readSurfaceCache, resetSurfaceCache } from "@/lib/surface-cache";
import { codingPlanCacheKey } from "@/lib/surface-prefetch";
import { CodingPlanCard } from "../qwen-coding-plan-card";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { authFetch, viewer } = vi.hoisted(() => ({ authFetch: vi.fn(), viewer: { id: "member-a" } }));
vi.mock("@/lib/auth-fetch", () => ({ authFetch }));
const listeners = new Set<() => void>();
vi.mock("@/lib/user", () => ({ getUserInfo: () => viewer, subscribeUserInfo(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
} }));
vi.mock("@/lib/edition", async (original) => ({ ...await original<typeof import("@/lib/edition")>(),
  deploymentCapabilities: () => ({ selfManagedProviders: true }) }));

const t = en.chrome.settingsModal.codingPlan;
const secret = "sk-sp-fictional";
const response = (connected: boolean) => Response.json({ enabled: true, connected, apiKey: secret });
let root: Root;
let host: HTMLDivElement;
const password = () => host.querySelector<HTMLInputElement>('input[type="password"]')!;
const cached = () => readSurfaceCache(codingPlanCacheKey("one", "member-a")).data;
async function show(workspaceId = "one", plan?: "aliyun-token-plan") {
  await act(async () => root.render(<I18nProvider locale="en" dict={en as unknown as Dictionary}>
    <CodingPlanCard workspaceId={workspaceId} plan={plan} />
  </I18nProvider>));
}
async function enter(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(password(), value);
    password().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function click(label: string) {
  await act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === label)!.click());
}

beforeEach(() => {
  resetSurfaceCache();
  authFetch.mockReset().mockImplementation(async () => response(false));
  viewer.id = "member-a";
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); resetSurfaceCache(); });

describe("personal Coding Plan connection", () => {
  it("separates Beijing status, endpoint, prices and limited new-user offers", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-20T00:00Z"));
    try {
      await show(); await enter("sk-sp-international");
      await show("one", "aliyun-token-plan");
      expect(password().value).toBe("");
      expect(host.textContent).toContain(en.chrome.settingsModal.tokenPlan.warning);
      for (const price of ["¥39 (¥19.50*) · 20,000 Credits", "¥79 (¥39.50*) · 45,000 Credits", "¥139 · 80,000 Credits", "¥312 · 200,000 Credits"]) {
        expect(host.textContent).toContain(price);
      }
      await enter(secret); authFetch.mockResolvedValueOnce(response(true)); await click(t.connect);
      expect(authFetch).toHaveBeenLastCalledWith(expect.stringContaining("/me/aliyun-token-plan?viewerId=member-a"), expect.objectContaining({ method: "PUT" }), "member-a");
      expect(readSurfaceCache(codingPlanCacheKey("one", "member-a", "aliyun-token-plan")).data).toEqual({ enabled: true, connected: true });
      expect(cached()).toEqual({ enabled: true, connected: false });
      now.mockReturnValue(Date.parse("2026-12-31T16:00Z"));
      authFetch.mockResolvedValueOnce(Response.json({ enabled: false, connected: false }));
      await show("two", "aliyun-token-plan");
      expect(password()).toBeNull();
      expect(host.textContent).not.toContain("¥19.50");
      expect(host.textContent).toContain("¥39 · 20,000 Credits");
    } finally { now.mockRestore(); }
  });

  it("recovers a cold status failure without reflecting the response", async () => {
    authFetch.mockResolvedValueOnce(new Response(secret, { status: 503 }));
    await show();
    expect(host.textContent).not.toContain(secret);
    expect(password()).toBeNull();
    await click(`${t.title}: ${t.retry}`);
    expect(password().value).toBe("");
    expect(cached()).toEqual({ enabled: true, connected: false });
  });

  it("publishes committed status, ignores late reads and keeps the connection after a failed replacement", async () => {
    await show();
    expect(cached()).toEqual({ enabled: true, connected: false });
    await enter(secret);
    let resolve!: (result: Response) => void;
    authFetch.mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }));
    await act(async () => { window.dispatchEvent(new Event("online")); });
    authFetch.mockResolvedValueOnce(response(true));
    await click(t.connect);
    expect(authFetch).toHaveBeenLastCalledWith(expect.stringMatching(/\/one\/me\/qwen-coding-plan\?viewerId=member-a$/),
      expect.objectContaining({ method: "PUT", redirect: "error", cache: "no-store", body: JSON.stringify({ apiKey: secret }) }), "member-a");
    await act(async () => resolve(response(false)));
    expect(password().value).toBe("");
    expect(cached()).toEqual({ enabled: true, connected: true });
    await enter(secret + "-replacement");
    authFetch.mockResolvedValueOnce(new Response(secret, { status: 422 }));
    await click(t.replace);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t.failed);
    expect(cached()).toEqual({ enabled: true, connected: true });
    await click(t.disconnect);
    expect(authFetch).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ method: "DELETE" }), "member-a");
    expect(cached()).toEqual({ enabled: true, connected: false });
    expect(password().value).toBe("");
    expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(secret);
  });

  it("remounts the password field across accounts and workspaces and hides disabled connections", async () => {
    await show();
    await enter(secret);
    await act(async () => { viewer.id = "member-b"; listeners.forEach(listener => listener()); });
    expect(password().value).toBe("");
    expect(authFetch).toHaveBeenLastCalledWith(expect.stringContaining("viewerId=member-b"), expect.objectContaining({ method: "GET" }), "member-b");
    await enter(secret);
    await show("two");
    expect(password().value).toBe("");
    authFetch.mockResolvedValueOnce(Response.json({ enabled: false, connected: false }));
    await show("three");
    expect(host.textContent).toBe("");
  });
});

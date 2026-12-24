// @vitest-environment jsdom
/** [COMP:app-web/models-settings] Only committed, viewer-specific booleans may reach Chat. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n/client";
import type { Dictionary } from "@/lib/i18n/dictionaries";
import { en } from "@/lib/i18n/dictionaries/en";
import { readSurfaceCache, resetSurfaceCache, seedSurfaceCache } from "@/lib/surface-cache";
import { codingPlanCacheKey, settingsModelsCacheKey } from "@/lib/surface-prefetch";
import { CodingPlanCard } from "../qwen-coding-plan-card";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { authFetch, viewer } = vi.hoisted(() => ({ authFetch: vi.fn(), viewer: { id: "member-a" } }));
vi.mock("@/lib/auth-fetch", () => ({ authFetch }));
vi.mock("@/components/ui/confirm-dialog", () => ({ confirmDialog: async () => true }));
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
  it("saves personal fallback consent without resending or caching the plan key", async () => {
    const settings = { enabled: true, connected: true, candidates: [], hasDeploymentProvider: true };
    const fallback = { fallbackProfileId: null, useDeployment: true };
    authFetch.mockResolvedValueOnce(Response.json(settings))
      .mockResolvedValueOnce(Response.json({ ...settings, fallback, apiKey: secret }));
    await show();
    await enter(secret);
    const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    await act(async () => toggle().click());
    expect(authFetch).toHaveBeenLastCalledWith(expect.stringContaining('/one/me/qwen-coding-plan?viewerId=member-a'),
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify(fallback) }), 'member-a');
    expect(cached()).toEqual({ ...settings, fallback });
    expect(toggle().getAttribute('aria-checked')).toBe('true');
  });

  it("verifies Beijing directly on Save and waits for the server before showing Connected", async () => {
    const plan = en.chrome.settingsModal.tokenPlan;
    const modelsKey = settingsModelsCacheKey("one");
    seedSurfaceCache(modelsKey, { managedRouteModels: {} });
    await show(); await enter("sk-sp-international");
    await show("one", "aliyun-token-plan");
    expect(password().value).toBe("");
    expect(password().labels?.[0].textContent).toBe(plan.key);
    expect(password().placeholder).toBe(plan.placeholder);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t.noKey);
    expect(host.querySelector('button[type="submit"]')?.hasAttribute("disabled")).toBe(true);
    expect(host.querySelector("details")).toBeNull();
    expect(host.textContent).not.toMatch(/¥|Credits|pricing|Save verifies|authorization|custom backends/);
    let resolve!: (result: Response) => void;
    authFetch.mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }));
    await enter(secret); await click(en.workspaceDetailInline.save);
    expect(authFetch).toHaveBeenCalledTimes(3); // two status reads, one verification
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t.verifying);
    expect(password().disabled).toBe(true);
    expect(readSurfaceCache(codingPlanCacheKey("one", "member-a", "aliyun-token-plan")).data).toEqual({ enabled: true, connected: false });
    await act(async () => resolve(response(true)));
    expect(authFetch).toHaveBeenLastCalledWith(expect.stringContaining("/one/aliyun-token-plan?viewerId=member-a"), expect.objectContaining({ method: "PUT", body: JSON.stringify({ apiKey: secret }) }), "member-a");
    expect(password().value).toBe("");
    expect(readSurfaceCache(modelsKey).data).toBeUndefined();
    expect(password().labels?.[0].textContent).toBe(plan.replace);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t.connected);
    expect(readSurfaceCache(codingPlanCacheKey("one", "member-a", "aliyun-token-plan")).data).toEqual({ enabled: true, connected: true });
    expect(cached()).toEqual({ enabled: true, connected: false });
    authFetch.mockResolvedValueOnce(Response.json({ enabled: false, connected: false }));
    await show("two", "aliyun-token-plan");
    expect(host.textContent).toBe("");
  });

  it("does not mark a new workspace connected when verification finishes in the old one", async () => {
    await show("one", "aliyun-token-plan");
    let resolve!: (result: Response) => void;
    authFetch.mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }));
    await enter(secret); await click(en.workspaceDetailInline.save);
    await show("two", "aliyun-token-plan");
    await act(async () => resolve(response(true)));
    expect(authFetch.mock.calls.map(call => call[1].method)).toEqual(["GET", "PUT", "GET"]);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t.noKey);
    expect(password().value).toBe("");
  });

  it.each(Object.keys(t.errors) as Array<keyof typeof t.errors>)("explains %s without rendering provider text or credentials", async code => {
    await show("one", "aliyun-token-plan");
    await enter(secret);
    authFetch.mockResolvedValueOnce(Response.json({ code, message: secret }, { status: code === "viewer_changed" ? 403 : 422 }));
    await click(en.workspaceDetailInline.save);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t.errors[code]);
    expect(host.textContent).not.toContain(secret);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t.noKey);
    expect(password().disabled).toBe(false);
  });

  it("does not echo unrecognized backend error codes", async () => {
    await show("one", "aliyun-token-plan"); await enter(secret);
    authFetch.mockResolvedValueOnce(Response.json({ code: secret, message: secret }, { status: 422 }));
    await click(en.workspaceDetailInline.save);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t.failed);
    expect(host.textContent).not.toContain(secret);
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
    await click(en.workspaceDetailInline.save);
    expect(authFetch).toHaveBeenLastCalledWith(expect.stringMatching(/\/one\/me\/qwen-coding-plan\?viewerId=member-a$/),
      expect.objectContaining({ method: "PUT", redirect: "error", cache: "no-store", body: JSON.stringify({ apiKey: secret }) }), "member-a");
    await act(async () => resolve(response(false)));
    expect(password().value).toBe("");
    expect(cached()).toEqual({ enabled: true, connected: true });
    await enter(secret + "-replacement");
    authFetch.mockResolvedValueOnce(new Response(secret, { status: 422 }));
    await click(en.workspaceDetailInline.save);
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

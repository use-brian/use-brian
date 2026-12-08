// @vitest-environment jsdom
import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ update: vi.fn(), read: vi.fn() }));
vi.mock("@/lib/api/workspaces", () => ({ updateWorkspacePickerPreferences: api.update }));
vi.mock("@/lib/auth-fetch", () => ({ authFetch: api.read }));
import { WorkspaceContextProvider, useWorkspaceContext, type WorkspaceContextValue } from "@/lib/workspace-context";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const base: WorkspaceContextValue = {
  workspaceId: "fictional-workspace", name: "Fictional workspace", role: "member",
  clearance: "internal", me: { id: "fictional-viewer" },
};
let host: HTMLDivElement, root: Root;
function MembershipProbe() {
  const {role, clearance, membershipConfirmed} = useWorkspaceContext();
  return <output>{membershipConfirmed === false ? "pending" : role + "/" + clearance}</output>;
}
async function render(value = base, apiUrl = "https://api.example") {
  await act(async () => { root.render(<StrictMode><WorkspaceContextProvider value={value} apiUrl={apiUrl}>
    <MembershipProbe /><button type="button">Fictional workspace control</button>
  </WorkspaceContextProvider></StrictMode>); });
}

describe("[COMP:app-web/workspace-context] workspace entry recency", () => {
  beforeEach(() => {
    api.update.mockReset().mockResolvedValue({});
    host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

  it("issues one logical write through effect replay and unchanged context rerenders", async () => {
    api.update.mockImplementation(() => new Promise(() => {}));
    await render();
    await render({ ...base, name: "Fictional renamed workspace" });
    expect(api.update).toHaveBeenCalledExactlyOnceWith(base.workspaceId, { opened: true }, "https://api.example");
    expect(host.querySelector("button")?.disabled).toBe(false);
  });

  it("records real workspace, viewer and API-origin transitions, including a return", async () => {
    await render();
    await render({ ...base, workspaceId: "fictional-second-workspace" });
    await render();
    await render({ ...base, me: { id: "fictional-second-viewer" } });
    await render({ ...base, me: { id: "fictional-second-viewer" } }, "https://other-api.example");
    expect(api.update).toHaveBeenCalledTimes(5);
    expect(api.update.mock.calls.map(call => call[0])).toEqual([
      base.workspaceId, "fictional-second-workspace", base.workspaceId, base.workspaceId, base.workspaceId,
    ]);
    expect(api.update.mock.calls.at(-1)?.[2]).toBe("https://other-api.example");
  });

  it("refreshes the viewer's role and clearance, rejects stale responses and hides denied membership", async () => {
    await render();
    const notify = () => act(async () => { window.dispatchEvent(new CustomEvent("sidan:workspace-identity-refresh", {
      detail: { workspaceId: base.workspaceId },
    })); });
    const payload = (role: "member" | "admin", clearance: "public" | "internal") =>
      Response.json({ id: base.workspaceId, me: base.me, role, clearance });
    let resolveOlder!: (response: Response) => void;
    api.read.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveOlder = resolve; }));
    await notify();
    expect(host.querySelector("output")?.textContent).toBe("pending");
    api.read.mockResolvedValueOnce(payload("admin", "public"));
    await notify();
    expect(host.querySelector("output")?.textContent).toBe("admin/public");
    await act(async () => resolveOlder(payload("member", "internal")));
    expect(host.querySelector("output")?.textContent).toBe("admin/public");
    api.read.mockResolvedValueOnce(payload("member", "public"));
    await notify();
    expect(host.querySelector("output")?.textContent).toBe("member/public");
    api.read.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await notify();
    expect(host.querySelector("output")?.textContent).toBe("pending");
  });

  it("does not loop after failure and retries on a real remount", async () => {
    api.update.mockRejectedValue(new Error("Fictional offline request"));
    await render();
    await render({ ...base });
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Fictional workspace control");
    await act(async () => root.unmount()); root = createRoot(host);
    await render();
    expect(api.update).toHaveBeenCalledTimes(2);
  });
});

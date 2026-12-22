// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import { resetSurfaceCache } from "@/lib/surface-cache";
import { useSurfaceCacheInvalidation } from "@/lib/surface-cache-invalidation";
import { ASSISTANT_REFRESH_EVENT } from "@/lib/assistant-events";
import StudioAssistantsPage from "../page";

const fixture = vi.hoisted(() => ({ fetch: vi.fn(), role: "member", query: "assistant=unavailable" }));
vi.mock("@/lib/auth-fetch", () => ({authFetch: fixture.fetch}));
vi.mock("next/navigation", () => ({useRouter: () => ({}), useSearchParams: () => new URLSearchParams(fixture.query), useParams: () => ({workspaceId:"work"})}));
vi.mock("@/lib/workspace-context", () => ({useWorkspaceContext: () => ({workspaceId:"work",role:fixture.role,clearance:"internal",me:{id:"viewer"}})}));
vi.mock("@/contexts/workspace-context", () => ({useWorkspaces: () => ({activeId:"work"})}));
vi.mock("@/components/studio/assistant-detail", () => ({AssistantDetail: ({id}:{id:string}) => <output>{id}</output>}));
(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement, root: Root;
function Surface() {
  useSurfaceCacheInvalidation("work");
  return <I18nProvider locale="en" dict={en}><StudioAssistantsPage /></I18nProvider>;
}
beforeEach(() => { resetSurfaceCache(); fixture.fetch.mockReset(); fixture.role="member"; fixture.query="assistant=unavailable"; host=document.createElement("div"); root=createRoot(host); });
afterEach(() => { act(() => root.unmount()); resetSurfaceCache(); });
async function mount() { await act(async () => root.render(<Surface />)); }

describe("[COMP:app-web/studio-assistants] member-visible directory", () => {
  it.each(["member","admin"])("offers the role-appropriate action for an empty directory (%s)", async role => {
    fixture.role=role;
    fixture.fetch.mockResolvedValue(Response.json({purpose:"directory",assistants:[]}));
    await mount();
    expect(host.textContent).toContain(en.studioPage.assistants.empty);
    expect(host.querySelector("a")?.getAttribute("href") ?? null).toBe(role === "member" ? "/w/work/organization?section=people" : null);
    expect(host.querySelector("button")?.textContent ?? null).toBe(role === "admin" ? en.studioPage.assistants.createTitle : null);
  });

  it("checks a deep link against the roster and removes the row and detail on access loss", async () => {
    fixture.fetch.mockImplementation(async () => Response.json({purpose:"directory",assistants:[{id:"eligible",name:"Available helper",workspaceId:"work"}]}));
    await mount();
    expect(host.querySelector("output")?.textContent).toBe("eligible");
    expect(host.textContent).toContain("Available helper");
    expect(host.textContent).not.toContain(en.studioPage.assistants.newCta);
    fixture.fetch.mockImplementation(async () => new Response(null,{status:403}));
    await act(async () => window.dispatchEvent(new CustomEvent(ASSISTANT_REFRESH_EVENT,{detail:{workspaceId:"work"}})));
    expect(host.textContent).toContain(en.studioPage.assistants.loadError);
    expect(host.textContent).not.toContain("Available helper");
    expect(host.querySelector("output,a,button")).toBeNull();
  });

  it("keeps a protected connector link off the first assistant when its target is missing", async () => {
    fixture.query += "&tab=tools&subTab=connectors&connectorInstanceId=instance";
    fixture.fetch.mockResolvedValue(Response.json({purpose:"directory",assistants:[{id:"eligible",name:"Available helper",workspaceId:"work"}]}));
    await mount();
    expect(host.querySelector("output")).toBeNull();
    expect(host.textContent).toContain(en.attendedSourceSetup.connectionUnavailable);
    expect(host.textContent).toContain("Available helper");
  });

  it("fails closed with an unfiltered directory from an older server", async () => {
    fixture.fetch.mockResolvedValue(Response.json({assistants:[{id:"unavailable",name:"Private helper"}]}));
    await mount();
    expect(host.textContent).toContain(en.studioPage.assistants.loadError);
    expect(host.textContent).not.toContain("Private helper");
    expect(host.querySelector("a,button")).toBeNull();
  });
});

// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import { invalidateSurfaceCache } from "@/lib/surface-cache";
import { TeamsArchivePicker } from "../teams-archive-picker";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@/lib/auth-fetch", () => ({ authFetch: mocks.fetch }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const copy = en.settings.connectors.msgraph;
let host: HTMLDivElement, root: Root;
let selections: { chatId: string; label: string; status: string; lastError?: string }[];
let rejectMutation: string | undefined;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  selections = [];
  rejectMutation = undefined;
  mocks.fetch.mockReset().mockImplementation(async (input: string, init?: RequestInit) => {
    const url = new URL(input, window.location.origin);
    expect(url.searchParams.get("workspaceId")).toBe("ws");
    if (url.pathname === "/api/msgraph-archive/instance/chats") {
      return Response.json(url.searchParams.has("cursor")
        ? { chats: [{ id: "second", label: "Second chat" }] }
        : { chats: [{ id: "first", label: "First chat" }], nextCursor: "page2" });
    }
    expect(url.pathname).toBe("/api/msgraph-archive/instance/selections");
    if (init?.method) {
      if (rejectMutation) return Response.json({ error: rejectMutation }, { status: 409 });
      const body = JSON.parse(String(init.body));
      selections = init.method === "PUT" ? [{ ...body, status: "syncing" }] : [];
      return new Response(null, { status: 204 });
    }
    return Response.json({ selections });
  });
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); invalidateSurfaceCache("msgraph-archive:"); });

async function click(label: string) {
  const button = [...host.querySelectorAll("button")].find(row => (row.getAttribute("aria-label") ?? row.textContent) === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

async function open() {
  await act(async () => root.render(<I18nProvider locale="en" dict={en}>
    <TeamsArchivePicker workspaceId="ws" instanceId="instance" />
  </I18nProvider>));
  await click(copy.archiveTitle);
}

describe("[COMP:app-web/teams-archive-picker]", () => {
  it("pages chats, adds one with the chosen history setting, and stops it on the same instance", async () => {
    await open();
    await click(copy.nextPage);
    await act(async () => (host.querySelector('[role=checkbox]') as HTMLElement).click());
    await click(copy.startArchive + " (Second chat)");
    expect(JSON.parse(mocks.fetch.mock.calls.find(([,init]) => init?.method === "PUT")![1].body))
      .toEqual({ chatId: "second", label: "Second chat", includeHistory: false });
    expect(host.textContent).toContain(copy.syncing);
    await click(copy.previousPage);
    await click(copy.stopArchive + " (Second chat)");
    expect(host.textContent).toContain(copy.noSelections);
  });

  it("keeps a selection manageable when the provider page omits it and reports rejected writes", async () => {
    selections = [{ chatId: "missing", label: "Previously selected", status: "error", lastError: "message_store_upgrade_required" }];
    rejectMutation = "archive_binding_conflict";
    await open();
    expect(host.textContent).toContain(copy.upgradeStore);
    await click(copy.stopArchive + " (Previously selected)");
    expect(host.querySelector('[role=alert]')?.textContent).toBe(copy.conflict);
    expect(host.textContent).toContain("Previously selected");
  });
});

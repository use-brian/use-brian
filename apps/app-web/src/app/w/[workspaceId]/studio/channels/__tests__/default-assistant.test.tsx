// @vitest-environment jsdom
/** [COMP:app-web/studio-channels] Default assistant and channel overrides. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import {
  attachChannelAssistant, detachChannelAssistant, type Channel, type ChannelAssistant,
} from "@/lib/api/channels";
import type { StudioAssistantSummary } from "@/lib/api/studio";
import { ChannelDetail } from "../page-client";

vi.mock("@/components/channel-identity/channel-identity", () => ({ ChannelIdentityFooter: () => null }));
vi.mock("@/contexts/workspace-context", async (original) => ({
  ...(await original<typeof import("@/contexts/workspace-context")>()),
  useWorkspaces: () => ({ workspaces: [] }),
}));
vi.mock("@/lib/api/channels", async (original) => ({
  ...(await original<typeof import("@/lib/api/channels")>()),
  attachChannelAssistant: vi.fn(),
  detachChannelAssistant: vi.fn(),
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tr = en.studioPage.channels;
const channel: Channel = {
  id: "channel", workspaceId: "workspace", channelType: "feishu", clearance: "internal",
  enabledCapabilities: ["chat"], status: "active", displayName: "Sample bot",
  createdAt: "2026-09-05T00:00:00Z", updatedAt: "2026-09-05T00:00:00Z",
  integrationId: null, config: null,
};
const assistants = [
  { id: "alpha", name: "First" },
  { id: "beta", name: "Second" },
] as StudioAssistantSummary[];
const initial: ChannelAssistant = {
  id: "default", assistantId: "alpha", channelId: channel.id, modelAlias: "max",
  externalSurfaceId: null, createdAt: channel.createdAt,
};
const override = { ...initial, id: "override", externalSurfaceId: "chat-123" };
const saved = { ...initial, assistantId: "beta" };
const onRoutingChanged = vi.fn();
let host: HTMLElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.mocked(attachChannelAssistant).mockResolvedValue(saved);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

async function render(routes: ChannelAssistant[], directory = assistants, canManageRouting = true) {
  await act(async () => {
    root.render(
      <I18nProvider locale="en" dict={en}>
        <ChannelDetail workspaceId={channel.workspaceId} channel={channel}
          canManageRouting={canManageRouting} routing={routes} assistants={directory} myClearance="internal" canRename
          onUpdated={vi.fn()} onRoutingChanged={onRoutingChanged} onDeleted={vi.fn()} />
      </I18nProvider>,
    );
  });
  const tab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find((node) => node.textContent === tr.detail.routing);
  if (!canManageRouting && !routes.some((r) => directory.some((a) => a.id === r.assistantId))) {
    expect(tab).toBeUndefined();
    return;
  }
  expect(tab).toBeDefined();
  if (tab!.getAttribute("aria-selected") !== "true") {
    await act(async () => tab!.click());
  }
  expect(tab!.getAttribute("aria-selected")).toBe("true");
}

function picker(label: string) {
  return host.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="' + label + '"]')!;
}
async function choose(label: string, name: string) {
  const trigger = picker(label);
  const disclosure = trigger.closest("details");
  if (disclosure && !disclosure.open) {
    await act(async () => disclosure.querySelector("summary")!.click());
  }
  await act(async () => trigger.click());
  const popup = document.getElementById(trigger.getAttribute("aria-controls")!);
  const item = [...popup!.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent === name)!;
  await act(async () => item.focus());
  await act(async () => item.click());
}

it.each([true, false])("saves one default without changing the model or touching overrides, existing %s", async (existing) => {
  await render(existing ? [override, initial] : [override]);
  expect(picker(tr.add.defaultAssistantLabel).textContent).toContain(existing ? "First" : tr.attachAssistantPlaceholder);
  await choose(tr.add.defaultAssistantLabel, "Second");
  expect(attachChannelAssistant).toHaveBeenCalledExactlyOnceWith("workspace", "channel", "beta", null);
  expect(detachChannelAssistant).not.toHaveBeenCalled();
  expect(onRoutingChanged).toHaveBeenCalledExactlyOnceWith(saved);
  await render([override, saved]);
  expect(picker(tr.add.defaultAssistantLabel).textContent).toContain("Second");
  expect(host.textContent).toContain("chat-123");
  expect(host.textContent).toContain(tr.routingModelMax);
});

it("requires a chat ID on the override form and never treats a blank as the default", async () => {
  await render([initial]);
  await choose(tr.chatOverrides, "Second");
  const attach = [...host.querySelectorAll("button")].find((el) => el.textContent === tr.attachSubmit)!;
  const input = host.querySelector<HTMLInputElement>('input[aria-label="' + tr.attachSurfacePlaceholder + '"]')!;
  async function fill(text: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  await fill(" ");
  expect(attach.disabled).toBe(true);
  await fill(" chat-123 ");
  vi.mocked(attachChannelAssistant).mockResolvedValueOnce({ ...override, assistantId: "beta" });
  await act(async () => attach.click());
  expect(attachChannelAssistant).toHaveBeenCalledExactlyOnceWith("workspace", "channel", "beta", "chat-123");
  expect(picker(tr.add.defaultAssistantLabel).textContent).toContain("First");
});

it("withholds stale routes and raw server detail after loss of assistant access", async () => {
  await render([initial, override]);
  await choose(tr.chatOverrides, "First");
  await render([initial, override], assistants.slice(1));
  expect(picker(tr.add.defaultAssistantLabel).textContent).toContain(tr.attachAssistantPlaceholder);
  expect(picker(tr.chatOverrides).textContent).toContain(tr.attachAssistantPlaceholder);
  expect(host.innerHTML).not.toMatch(/First|alpha|chat-123|Unknown assistant/);
  vi.mocked(attachChannelAssistant).mockRejectedValueOnce(new Error("First (alpha)"));
  await choose(tr.add.defaultAssistantLabel, "Second");
  expect(onRoutingChanged).toHaveBeenCalledExactlyOnceWith();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(tr.routingSaveError);
  expect(host.innerHTML).not.toMatch(/First|alpha|chat-123|Unknown assistant/);
  expect(picker(tr.add.defaultAssistantLabel).textContent).toContain(tr.attachAssistantPlaceholder);
});

it("shows members only visible assignments, without default, model or override controls", async () => {
  await render([initial, override], assistants, false);
  const panel = [...host.querySelectorAll("section")].find((node) => node.textContent?.includes(tr.routingTitle))!;
  expect(panel.textContent).toContain("First");
  expect(panel.textContent).toContain("chat-123");
  expect(panel.querySelector("button, input, [role=combobox]")).toBeNull();
  await render([initial, override], assistants.slice(1), false);
  expect(host.textContent).not.toContain(tr.routingTitle);
  expect(host.innerHTML).not.toMatch(/First|alpha|chat-123/);
});

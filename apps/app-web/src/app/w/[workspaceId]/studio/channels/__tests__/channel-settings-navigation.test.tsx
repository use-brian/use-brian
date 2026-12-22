// @vitest-environment jsdom
/** [COMP:app-web/studio-channels] Channel detail navigation and provider actions. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { deleteChannel, type Channel } from "@/lib/api/channels";
import { deleteEmailInbox } from "@/lib/api/email-inboxes";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import StudioChannelsPage, { ChannelDetail } from "../page-client";

vi.mock("@/contexts/workspace-context", async (original) => ({
  ...(await original<typeof import("@/contexts/workspace-context")>()),
  useWorkspaces: () => ({ activeId: "workspace", workspaces: [] }),
}));
vi.mock("@/components/studio/studio-topbar", () => ({ StudioTopbarActions: () => null }));
vi.mock("@/components/channel-identity/channel-identity", () => ({
  ChannelIdentityFooter: () => <div data-testid="identity" />,
}));
vi.mock("@/components/ui/confirm-dialog", () => ({ confirmDialog: vi.fn() }));
vi.mock("@/lib/api/channels", async (original) => ({
  ...(await original<typeof import("@/lib/api/channels")>()),
  deleteChannel: vi.fn(),
}));
vi.mock("@/lib/api/email-inboxes", async (original) => ({
  ...(await original<typeof import("@/lib/api/email-inboxes")>()),
  probeEmailInboxes: vi.fn().mockResolvedValue({ configured: false }),
  deleteEmailInbox: vi.fn(),
}));
vi.mock("@/lib/api/whatsapp-ingest", async (original) => ({
  ...(await original<typeof import("@/lib/api/whatsapp-ingest")>()),
  getWhatsappIngest: vi.fn().mockResolvedValue({ connected: true, groups: [] }),
  getWhatsappBot: vi.fn().mockRejectedValue(new Error("unavailable")),
}));
vi.mock("../use-channels-data", () => ({
  useChannelsData: () => ({
    channels: [channel, otherChannel],
    routing: {},
    assistants: [],
    myClearance: "internal",
    myRole: "admin",
    updateChannels: vi.fn(),
    updateRouting: vi.fn(),
  }),
}));

const tr = en.studioPage.channels;
const channel: Channel = {
  id: "feishu-channel", workspaceId: "workspace", channelType: "feishu", clearance: "internal",
  enabledCapabilities: ["chat"], status: "active", displayName: "Sample Feishu bot",
  createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", integrationId: null, config: null,
};
const otherChannel: Channel = { ...channel, id: "other-channel", displayName: "Second Feishu bot" };
let host: HTMLElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function tab(label: string) {
  return [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((node) => node.textContent === label)!;
}

async function clickTab(label: string) {
  await act(async () => tab(label).click());
}

it("moves between tabs with the keyboard and preserves a routing draft only on its channel", async () => {
  await act(async () => root.render(<I18nProvider locale="en" dict={en}><StudioChannelsPage /></I18nProvider>));
  const gradients = [...host.querySelectorAll("linearGradient")];
  expect(gradients).toHaveLength(3);
  expect(new Set(gradients.map(({ id }) => id)).size).toBe(3);
  expect(host.querySelector("header")?.textContent).toContain(tr.platforms.feishu);
  const reply = tab(tr.detail.replies);
  expect(reply.getAttribute("aria-selected")).toBe("true");
  await act(async () => {
    reply.focus();
    reply.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(document.activeElement).toBe(tab(tr.detail.access));
  expect(reply.getAttribute("aria-selected")).toBe("true");

  await clickTab(tr.detail.routing);
  const field = host.querySelector<HTMLInputElement>(`input[aria-label="${tr.attachSurfacePlaceholder}"]`)!;
  const disclosure = field.closest("details")!;
  const enabledPanel = field.closest('[role="tabpanel"]')!;
  await act(async () => {
    disclosure.open = true;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "draft-chat-id");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await clickTab(tr.detail.identity);
  expect(host.querySelector('[data-testid="identity"]')).not.toBeNull();
  expect(enabledPanel.hasAttribute("hidden")).toBe(true);
  await clickTab(tr.detail.routing);
  expect(field.isConnected).toBe(true);
  expect(field.value).toBe("draft-chat-id");
  expect(disclosure.open).toBe(true);

  const second = [...host.querySelectorAll("aside button")].find((button) => button.textContent?.includes(otherChannel.displayName)) as HTMLButtonElement;
  await act(async () => second.click());
  expect(tab(tr.detail.replies).getAttribute("aria-selected")).toBe("true");
  expect(field.isConnected).toBe(false);
  await clickTab(tr.detail.routing);
  expect(host.querySelector<HTMLInputElement>(`input[aria-label="${tr.attachSurfacePlaceholder}"]`)!.value).toBe("");
});

it("uses the inbox teardown only after the user confirms the header action", async () => {
  const email: Channel = { ...channel, id: "email-channel", channelType: "email" };
  const onDeleted = vi.fn();
  vi.mocked(confirmDialog).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  vi.mocked(deleteEmailInbox).mockResolvedValue();
  await act(async () => root.render(
    <I18nProvider locale="en" dict={en}>
      <ChannelDetail workspaceId={email.workspaceId} channel={email} routing={[]} assistants={[]}
        myClearance="internal" canRename={false} onUpdated={vi.fn()} onRoutingChanged={vi.fn()} onDeleted={onDeleted} />
    </I18nProvider>,
  ));
  expect(tab(tr.detail.inbox).getAttribute("aria-selected")).toBe("true");
  expect(tab(tr.detail.identity)).toBeUndefined();
  expect(host.querySelector(`[aria-label="${tr.rename.action}"]`)).toBeNull();
  async function disconnect() {
    const trigger = host.querySelector<HTMLButtonElement>(`button[aria-label="${tr.detail.actions}"]`)!;
    await act(async () => trigger.click());
    const action = document.querySelector<HTMLElement>('[role="menuitem"]')!;
    await act(async () => action.click());
  }
  await disconnect();
  expect(confirmDialog).toHaveBeenCalledWith(expect.objectContaining({ variant: "destructive" }));
  expect(deleteEmailInbox).not.toHaveBeenCalled();
  await disconnect();
  expect(deleteEmailInbox).toHaveBeenCalledExactlyOnceWith({ workspaceId: email.workspaceId, channelId: email.id });
  expect(deleteChannel).not.toHaveBeenCalled();
  expect(onDeleted).toHaveBeenCalledExactlyOnceWith(email.id);
});

it("keeps official WhatsApp account linking out of linked-device settings", async () => {
  const linkedChannel: Channel = { ...channel, channelType: "whatsapp" };
  await act(async () => root.render(
    <I18nProvider locale="en" dict={en}>
      <ChannelDetail workspaceId={linkedChannel.workspaceId} channel={linkedChannel} routing={[]} assistants={[]}
        myClearance="internal" canRename={false} onUpdated={vi.fn()} onRoutingChanged={vi.fn()} onDeleted={vi.fn()} />
    </I18nProvider>,
  ));
  expect(tab(tr.detail.replies).getAttribute("aria-selected")).toBe("true");
  expect(tab(tr.detail.identity)).toBeUndefined();
});

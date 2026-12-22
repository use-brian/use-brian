// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { updateChannelConfig, type Channel } from "@/lib/api/channels";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import { ChannelConfigSection } from "../page-client";

vi.mock("@/lib/api/channels", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/channels")>()),
  updateChannelConfig: vi.fn(),
}));

const fixture: Channel = {
  id: "channel-1",
  workspaceId: "workspace-1",
  integrationId: "integration-1",
  channelType: "slack",
  displayName: "Notifications bot",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  status: "active",
  clearance: "public",
  enabledCapabilities: ["chat"],
  config: {},
};

describe("[COMP:app-web/studio-channels] reply settings and examples", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.resetAllMocks();
  });

  async function render(channel: Channel) {
    await act(async () => root.render(
      <I18nProvider locale="en" dict={en}>
        <ChannelConfigSection
          workspaceId={channel.workspaceId}
          channel={channel}
          assistantName="Example assistant"
          accessSlot={null}
          onUpdated={vi.fn()}
        />
      </I18nProvider>,
    ));
  }

  function getSwitch(label: string) {
    return Array.from(host.querySelectorAll<HTMLElement>('[role="switch"]')).find((control) =>
      document.getElementById(control.getAttribute("aria-labelledby") ?? "")?.textContent === label
    );
  }

  it("updates a localized Slack example after saving the thread switch and reaction", async () => {
    await render(fixture);
    expect(host.querySelector("figcaption")?.textContent).toBe("Example group conversation");
    expect(host.querySelector("figure")?.textContent).toContain("@Brian");
    expect(host.querySelector("figure")?.textContent).not.toContain("@Example assistant");

    vi.mocked(updateChannelConfig).mockResolvedValueOnce({
      ...fixture, config: { replyInThread: true },
    });
    await act(async () => getSwitch("Reply in thread")?.click());
    expect(updateChannelConfig).toHaveBeenLastCalledWith(fixture.workspaceId, fixture.id, { replyInThread: true });
    expect(host.querySelector("figcaption")?.textContent).toBe("Example threaded reply");

    vi.mocked(updateChannelConfig).mockResolvedValueOnce({
      ...fixture, config: { replyInThread: true, ackReaction: "eyes" },
    });
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label=":eyes:"]')?.click());
    expect(updateChannelConfig).toHaveBeenLastCalledWith(fixture.workspaceId, fixture.id, { ackReaction: "eyes" });
    expect(host.querySelector("figure")?.textContent).toContain("👀");
  });

  it("keeps a failed custom reaction draft available to retry", async () => {
    await render(fixture);
    const custom = Array.from(host.querySelectorAll("button"))
      .find((button) => button.textContent === "Custom reaction");
    await act(async () => custom?.click());
    const input = host.querySelector<HTMLInputElement>("form input")!;
    const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setInputValue.call(input, ":sparkles:");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const form = host.querySelector("form")!;
    vi.mocked(updateChannelConfig).mockRejectedValueOnce(new Error("offline"));
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(en.studioPage.channels.saveError);
    expect(host.querySelector<HTMLInputElement>("form input")?.value).toBe(":sparkles:");
    expect(host.querySelector("figure")?.textContent).not.toContain(":sparkles:");

    vi.mocked(updateChannelConfig).mockResolvedValueOnce({ ...fixture, config: { ackReaction: "sparkles" } });
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(updateChannelConfig).toHaveBeenLastCalledWith(fixture.workspaceId, fixture.id, { ackReaction: "sparkles" });
    expect(host.querySelector("form")).toBeNull();
    expect(host.querySelector("figure")?.textContent).toContain(":sparkles:");
  });

  it("applies Telegram topic exceptions to the fictional example", async () => {
    const channel: Channel = {
      ...fixture,
      channelType: "telegram",
      config: {
        seenChats: [{
          chatId: "-1001",
          chatType: "group",
          chatTitle: "Design discussion",
          isForum: true,
          lastSeenAt: fixture.updatedAt,
          topics: [{ topicId: 22, name: "Review", lastSeenAt: fixture.updatedAt }],
        }],
      },
    };
    await render(channel);
    vi.mocked(updateChannelConfig).mockResolvedValueOnce({
      ...channel,
      config: { ...channel.config, requireMentionOverrides: [{ chatId: "-1001", topicId: 22 }] },
    });
    await act(async () => getSwitch("Review")?.click());
    expect(updateChannelConfig).toHaveBeenLastCalledWith(channel.workspaceId, channel.id, {
      requireMentionOverrides: [{ chatId: "-1001", topicId: 22 }],
    });
    const preview = host.querySelector("figure");
    expect(preview?.querySelector("figcaption")?.textContent).toBe("Example topic conversation");
    expect(preview?.textContent).not.toContain("@Brian");
    expect(preview?.textContent).not.toContain("Design discussion");
  });
});

// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Channel } from "@/lib/api/channels";
import { updateEmailInbox, type EmailInbox } from "@/lib/api/email-inboxes";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import { EmailInboxSection } from "../page-client";

vi.mock("@/lib/api/email-inboxes", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/email-inboxes")>(),
  updateEmailInbox: vi.fn(),
}));
vi.mock("@/components/connectors/connector-tool-governance", () => ({
  WorkspaceConnectorToolList: () => null,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const channel: Channel = {
  id: "inbox_channel",
  workspaceId: "workspace_1",
  channelType: "email",
  clearance: "internal",
  enabledCapabilities: ["chat"],
  status: "active",
  displayName: "Team inbox",
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
  integrationId: "integration_1",
  config: null,
};
const inbox: EmailInbox = {
  channelId: channel.id,
  address: "hello@example.com",
  displayName: channel.displayName,
  status: "active",
  assistantId: null,
  accessMode: "allowlist",
  allowlist: ["partner@example.com"],
  senderRoutes: [],
  connectorInstanceId: "connector_1",
  lastEventAt: null,
  createdAt: channel.createdAt,
};

function EmailTabs({ active, onChanged }: { active: "inbox" | "access" | "routing"; onChanged: () => void }) {
  const [accessSlot, setAccessSlot] = useState<HTMLDivElement | null>(null);
  const [routingSlot, setRoutingSlot] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <div data-panel="inbox" hidden={active !== "inbox"}>
        <EmailInboxSection workspaceId={channel.workspaceId} channel={channel} inbox={inbox}
          assistants={[]} accessSlot={accessSlot} routingSlot={routingSlot} onChanged={onChanged} />
      </div>
      <div data-panel="access" hidden={active !== "access"} ref={setAccessSlot} />
      <div data-panel="routing" hidden={active !== "routing"} ref={setRoutingSlot} />
    </>
  );
}

afterEach(() => vi.resetAllMocks());

describe("[COMP:app-web/studio-channels] Specialized channel settings", () => {
  it("places email settings in their panels and retains the sender draft until it saves", async () => {
    const em = en.studioPage.channels.email;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const onChanged = vi.fn();
    const render = (active: Parameters<typeof EmailTabs>[0]["active"]) => act(async () => {
      root.render(<I18nProvider locale="en" dict={en}><EmailTabs active={active} onChanged={onChanged} /></I18nProvider>);
    });

    try {
      vi.mocked(updateEmailInbox).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(undefined);
      await render("routing");

      const inboxPanel = host.querySelector('[data-panel="inbox"]')!;
      const accessPanel = host.querySelector('[data-panel="access"]')!;
      const rulesPanel = host.querySelector('[data-panel="routing"]')!;
      expect(inboxPanel.textContent).toContain(inbox.address);
      expect(inboxPanel.textContent).toContain(em.handledByLabel);
      expect(accessPanel.textContent).toContain(em.accessModeLabel);
      expect(accessPanel.textContent).not.toContain(em.guestSafetyLabel);
      await render("access");
      const help = accessPanel.querySelector<HTMLButtonElement>(`button[aria-label="About ${em.accessModeLabel}"]`)!;
      await act(async () => help.click());
      expect(document.body.textContent).toContain(em.guestSafetyHint);
      await act(async () => help.click());
      await render("routing");
      expect(rulesPanel.textContent).toContain(inbox.allowlist[0]);
      expect(rulesPanel.querySelector('[aria-label="Remove partner@example.com"]')).not.toBeNull();

      const input = rulesPanel.querySelector("input[type=email]") as HTMLInputElement;
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => {
        setValue.call(input, "new@example.com");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });

      await render("access");
      await render("routing");
      expect(rulesPanel.querySelector("input[type=email]")).toBe(input);
      expect(input.value).toBe("new@example.com");

      const submit = () => act(async () => {
        input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      await submit();
      expect(rulesPanel.querySelector('[role="alert"]')?.textContent).toBe(em.saveError);
      expect(input.value).toBe("new@example.com");
      expect(onChanged).not.toHaveBeenCalled();

      await submit();
      expect(updateEmailInbox).toHaveBeenCalledTimes(2);
      expect(updateEmailInbox).toHaveBeenLastCalledWith({
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        allowlist: ["partner@example.com", "new@example.com"],
      });
      expect(onChanged).toHaveBeenCalledOnce();
      expect(rulesPanel.querySelector('[role="alert"]')).toBeNull();
      expect(input.value).toBe("");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

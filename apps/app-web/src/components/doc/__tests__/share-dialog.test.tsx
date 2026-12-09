// @vitest-environment jsdom
/** [COMP:app-web/share-dialog] Private placement controls the Share tab. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import type { Dictionary } from "@/lib/i18n/dictionaries";
import type { ViewMetadata } from "@/lib/api/views";
import { ShareDialog } from "../share-dialog";

const { revokeGrant } = vi.hoisted(() => ({ revokeGrant: vi.fn() }));

vi.mock("@/lib/api/views", () => ({
  listShareGrants: async () => ({
    identityGrants: [
      { id: "saved-grant", principalType: "user", principalRef: "viewer", principalLabel: "Workspace member", role: "edit" },
      { id: "saved-default", principalType: "workspace", principalRef: "space", role: "edit" },
    ],
    publish: { published: false, indexable: false, role: "view" },
  }),
  listShareableMembers: async () => [],
  listWorkspaceGroups: async () => [],
  getSiteState: async () => null,
  revokeGrant,
}));
vi.mock("@/components/internal-link-control", () => ({ InternalLinkControl: () => null }));
vi.mock("@/components/settings-modal/settings-modal", () => ({ openWorkspaceSettings: vi.fn() }));

const dict = en as unknown as Dictionary;
const share = dict.docPage.share;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  revokeGrant.mockReset().mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

type Placement = Pick<ViewMetadata, "teamspaceId" | "sharedProjectId">;

async function renderShare(placement: Placement, canManageShare: boolean) {
  await act(async () => root.render(
    <I18nProvider locale="en" dict={dict}>
      <ShareDialog
        page={{ id: "page", workspaceId: "space", ...placement }}
        currentUser={{ id: "owner", name: "Creator" }}
        canManageShare={canManageShare}
      />
    </I18nProvider>,
  ));
}

async function openShare(placement: Placement, canManageShare = true) {
  await renderShare(placement, canManageShare);
  const trigger = container.querySelector<HTMLButtonElement>(`[aria-label="${share.shareButton}"]`)!;
  await act(async () => trigger.click());
  return document.querySelector<HTMLElement>('[data-slot="popover-content"]')!;
}

describe("[COMP:app-web/share-dialog] internal page audience", () => {
  it("shows previously saved roles on a Private Page, with removal and copying available", async () => {
    const panel = await openShare({ teamspaceId: null });
    expect(panel.querySelector(`[placeholder="${share.invitePlaceholder}"]`)).toBeNull();
    expect(panel.textContent).toContain("Workspace member");
    expect(panel.textContent).toContain(share.savedRole);
    expect(panel.textContent).toContain(share.workspaceDefault);
    expect(panel.textContent).not.toContain(share.pageAudience);
    expect(panel.textContent).toContain(share.privatePageAccess);
    expect(panel.textContent).toContain(share.copyLink);
    const remove = [...panel.querySelectorAll("button")].find(button => button.textContent === share.remove)!;
    await act(async () => remove.click());
    expect(revokeGrant).toHaveBeenCalledWith("page", "saved-grant");
  });

  it.each([
    { teamspaceId: "teamspace" },
    { teamspaceId: null, sharedProjectId: "project" },
  ])("keeps the role controls for shared placement %j", async (placement) => {
    const panel = await openShare(placement);
    expect(panel.querySelector(`[placeholder="${share.invitePlaceholder}"]`)).toBeTruthy();
    expect(panel.textContent).toContain(share.roleWrite);
    expect(panel.textContent).toContain(share.pageAudience);
  });

  it("updates an open Share panel when the page moves to Private", async () => {
    const panel = await openShare({ teamspaceId: "teamspace" });
    await renderShare({ teamspaceId: null }, true);
    expect(panel.querySelector(`[placeholder="${share.invitePlaceholder}"]`)).toBeNull();
    expect(panel.textContent).toContain(share.privatePageAccess);
  });

  it("shows saved roles without mutation controls to a shared Page reader", async () => {
    const panel = await openShare({ teamspaceId: "teamspace" }, false);
    expect(panel.querySelector(`[placeholder="${share.invitePlaceholder}"]`)).toBeNull();
    expect(panel.textContent).toContain(share.roleWrite);
    expect([...panel.querySelectorAll("button")].some(button => button.textContent === share.roleWrite)).toBe(false);
    expect(panel.textContent).not.toContain(share.remove);
  });
});

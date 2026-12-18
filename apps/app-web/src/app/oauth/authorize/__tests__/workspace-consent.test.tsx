// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/lib/i18n/dictionaries/en";
import { decideWorkspaceConsent, fetchWorkspaceConsent, type WorkspaceConsentReview } from "@/lib/api/workspace-consent";
import { WorkspaceConsent } from "../workspace-consent";

const params = new URLSearchParams();
vi.mock("next/navigation", () => ({ useSearchParams: () => params }));
vi.mock("@/lib/i18n/client", () => ({ useT: () => en }));
vi.mock("@/lib/api/workspace-consent", () => ({ fetchWorkspaceConsent: vi.fn(), decideWorkspaceConsent: vi.fn() }));

const t = en.applicationConsent;
const workspace = { id: "22222222-2222-4222-8222-222222222222", name: "Cedar Workshop" };
const review: WorkspaceConsentReview = {
  accountId: "44444444-4444-4444-8444-444444444444",
  clientName: "Field Notes",
  clientUri: null,
  scope: "read_write",
  workspaces: [workspace],
  workspaceAccessAvailable: true,
};
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.resetAllMocks();
  params.set("req", "signed-request");
  params.delete("assistant");
  vi.mocked(decideWorkspaceConsent).mockReturnValue(new Promise(() => {}));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function mount(current: WorkspaceConsentReview) {
  vi.mocked(fetchWorkspaceConsent).mockResolvedValue(current);
  await act(async () => root.render(<WorkspaceConsent />));
}

function button(label: string) {
  const found = [...host.querySelectorAll("button")].find(node => node.textContent?.trim() === label);
  expect(found, label).toBeDefined();
  return found!;
}

function select(label: string) {
  const control = [...host.querySelectorAll("label")].find(node => node.textContent === label)?.control;
  expect(control, label).toBeInstanceOf(HTMLButtonElement);
  expect(control?.getAttribute("role")).toBe("combobox");
  return control as HTMLButtonElement;
}

async function choose(trigger: HTMLButtonElement, value: string) {
  await act(async () => trigger.click());
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent?.trim() === value);
  expect(option, value).toBeDefined();
  await act(async () => option!.focus());
  await act(async () => option!.click());
}

describe("[COMP:app-web/workspace-consent] workspace OAuth review", () => {
  it("names the requesting client and allows precisely the workspace, scope and access selected", async () => {
    const second = { ...workspace, id: "33333333-3333-4333-8333-333333333333", name: "River Workshop" };
    const current = { ...review, workspaces: [workspace, second] };
    await mount(current);
    expect(host.querySelector("h1")?.textContent).toContain(current.clientName);
    expect(host.textContent).toContain(t.accountId.replace("{id}", current.accountId!));
    const choices = [...host.querySelectorAll<HTMLInputElement>('input[type=radio]')];
    expect(choices.map(choice => choice.labels?.[0].textContent?.trim())).toEqual([workspace.name, second.name]);
    expect(choices.every(choice => !choice.checked)).toBe(true);
    expect(button(t.allow).disabled).toBe(true);
    await act(async () => choices[1].click());
    await choose(select(t.scope), t.read);
    await act(async () => host.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    expect(decideWorkspaceConsent).not.toHaveBeenCalled();
    const allow = button(t.allow);
    await act(async () => allow.click());
    expect(decideWorkspaceConsent).toHaveBeenCalledExactlyOnceWith("signed-request", undefined, current, {
      decision: "allow", workspaceId: second.id, grantedScope: "read", workspaceAccess: false,
    });
    expect(allow.textContent).toContain(t.submitting);
    expect(button(t.deny).disabled).toBe(true);
  });

  it("allows declining before choosing a workspace", async () => {
    await mount({ ...review, workspaces: [] });
    expect(button(t.allow).disabled).toBe(true);
    await act(async () => button(t.deny).click());
    expect(decideWorkspaceConsent).toHaveBeenCalledWith("signed-request", undefined, expect.anything(),
      { decision: "deny", grantedScope: "read_write", workspaceAccess: true });
  });

  it("keeps required assistant access checked and shows pending feedback on Deny", async () => {
    const assistant = "11111111-1111-4111-8111-111111111111";
    params.set("assistant", assistant);
    const current = { ...review, scope: "read" as const, assistantId: assistant, workspaceAccessRequired: true };
    await mount(current);
    const checkbox = host.querySelector<HTMLElement>('[role="checkbox"]')!;
    await act(async () => checkbox.click());
    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    await act(async () => select(t.scope).click());
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(options.map(option => option.textContent?.trim())).toEqual([t.read]);
    await act(async () => options[0].focus());
    await act(async () => options[0].click());
    const deny = button(t.deny);
    await act(async () => deny.click());
    expect(decideWorkspaceConsent).toHaveBeenCalledExactlyOnceWith("signed-request", assistant, current, {
      decision: "deny", workspaceId: workspace.id, grantedScope: "read", workspaceAccess: true,
    });
    expect(deny.textContent).toContain(t.submitting);
    expect(button(t.allow).disabled).toBe(true);
  });

  it("describes a memory-only workspace and submits without expanded access", async () => {
    const current = { ...review, workspaces: [{ ...workspace, memoryOnly: true }] };
    await mount(current);
    expect(host.textContent).toContain(en.workspaceConsent.memoryOnly);
    await act(async () => button(t.allow).click());
    expect(decideWorkspaceConsent).toHaveBeenCalledExactlyOnceWith("signed-request", undefined, current, {
      decision: "allow", workspaceId: workspace.id, grantedScope: "read_write", workspaceAccess: false,
    });
  });
});

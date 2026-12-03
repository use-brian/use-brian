// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEETING_NOTES_STARTER, starterExtractionSpec, type CustomPageTemplateSummary } from "@use-brian/doc-model";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import { zh } from "@/lib/i18n/dictionaries/zh";

const mocks = vi.hoisted(() => ({ list: vi.fn(), open: vi.fn(), dialog: vi.fn(), create: vi.fn(), push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/lib/api/views", async (original) => ({
  ...await original<typeof import("@/lib/api/views")>(),
  createCustomPageTemplate: mocks.create,
  listBlueprintRecords: mocks.list,
  openBlueprintRecordPage: mocks.open,
}));
vi.mock("@/lib/brain-events", () => ({ requestBrainRefresh: mocks.refresh }));
vi.mock("@/components/brain/use-generate-from-brain", () => ({ useGenerateFromBrain: () => vi.fn() }));
vi.mock("@/components/ui/confirm-dialog", () => ({ confirmDialog: mocks.dialog }));
import { BlueprintRecordsSection } from "../blueprint-records";
import { BlueprintsLibrary } from "../blueprints-library";

let root: Root;
let container: HTMLDivElement;
const copy = en.brainPage.blueprints;
const installed = { id: "installed-blueprint" };
const existing = {
  id: "existing-blueprint", name: "Existing blueprint", description: "Our own contract",
  extraction: starterExtractionSpec(MEETING_NOTES_STARTER),
} as CustomPageTemplateSummary;

async function mount({
  blueprints = [] as CustomPageTemplateSummary[] | null,
  search = "", readOnly = false, workspaceId = "workspace", locale = "en" as "en" | "zh",
} = {}) {
  await act(async () => root.render(
    <StrictMode>
      <I18nProvider locale={locale} dict={locale === "zh" ? zh : en}>
        <BlueprintsLibrary key={workspaceId} workspaceId={workspaceId} blueprints={blueprints}
          search={search} readOnly={readOnly} onNewBlueprint={vi.fn()} onDeleteBlueprint={vi.fn()} />
      </I18nProvider>
    </StrictMode>,
  ));
}
function installButton(label = "Install Meeting notes") {
  return [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.create.mockReset().mockResolvedValue(installed);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

describe("[COMP:web/blueprints-library] starter installation", () => {
  it.each([
    { blueprints: [], search: "" },
    { blueprints: [existing], search: "" },
    { blueprints: [existing], search: "no matching blueprint" },
    { blueprints: null, search: "" },
  ])("offers explicit installation regardless of roster or search: %j", async (props) => {
    await mount(props);
    expect(installButton()).toBeDefined();
    expect(installButton().disabled).toBe(false);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("creates a complete editable copy, refreshes the workspace, and opens its editor", async () => {
    await mount({ blueprints: [existing] });
    await act(async () => installButton().click());
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.create).toHaveBeenCalledWith("workspace", expect.objectContaining({
      name: en.recordings.starterName,
      description: en.recordings.starterDescription,
      category: "meeting",
      extraction: starterExtractionSpec(MEETING_NOTES_STARTER),
    }));
    const input = mocks.create.mock.calls[0][1];
    expect(input.blocks).toHaveLength(MEETING_NOTES_STARTER.blocks.length);
    expect(input.blocks.map((b: { id: string }) => b.id)).not.toEqual(MEETING_NOTES_STARTER.blocks.map((b) => b.id));
    expect(mocks.refresh).toHaveBeenCalledWith("workspace");
    expect(mocks.push).toHaveBeenCalledWith("/w/workspace/brain/blueprints/installed-blueprint");
  });

  it("stores the localized starter name and description", async () => {
    await mount({ locale: "zh" });
    await act(async () => installButton(zh.brainPage.blueprints.starterInstall.replace("{name}", zh.recordings.starterName)).click());
    expect(mocks.create).toHaveBeenCalledWith("workspace", expect.objectContaining({
      name: zh.recordings.starterName, description: zh.recordings.starterDescription,
    }));
  });

  it("blocks repeated clicks and shows pending feedback until the write finishes", async () => {
    let resolve!: (value: typeof installed) => void;
    mocks.create.mockReturnValue(new Promise((done) => { resolve = done; }));
    await mount();
    const button = installButton();
    await act(async () => { button.click(); button.click(); });
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(installButton(copy.starterInstalling).disabled).toBe(true);
    expect(mocks.push).not.toHaveBeenCalled();
    await act(async () => resolve(installed));
    expect(mocks.push).toHaveBeenCalledTimes(1);
  });

  it("disables installation for offline/read-only content", async () => {
    await mount({ readOnly: true });
    expect(installButton().disabled).toBe(true);
    await act(async () => installButton().click());
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("reports failure without navigation or refresh and allows an explicit retry", async () => {
    mocks.create.mockRejectedValueOnce(new Error("unavailable"));
    await mount();
    await act(async () => installButton().click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(copy.starterInstallFailed);
    expect(installButton().disabled).toBe(false);
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
    await act(async () => installButton().click());
    expect(mocks.create).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(mocks.push).toHaveBeenCalledTimes(1);
  });

  it("does not navigate back to the previous workspace when installation finishes late", async () => {
    let resolve!: (value: typeof installed) => void;
    mocks.create.mockReturnValue(new Promise((done) => { resolve = done; }));
    await mount();
    await act(async () => installButton().click());
    await mount({ workspaceId: "other-workspace" });
    await act(async () => resolve(installed));
    expect(mocks.refresh).toHaveBeenCalledWith("workspace");
    expect(mocks.push).not.toHaveBeenCalled();
    expect(installButton().disabled).toBe(false);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

const row = {
  id: "r1", subject: "Interview", sourceKind: "chat", status: "incomplete",
  missing: ["owner", "date"], updatedAt: "2026-01-14T12:00:00Z",
};
const rows = [row, { ...row, id: "r2", subject: "Review", status: "complete" }];
const toggle = () => act(async () => container.querySelector<HTMLButtonElement>("[aria-expanded]")!.click());
const full = (id = existing.id) => act(async () => root.render(
  <I18nProvider locale="en" dict={en}>
    <BlueprintRecordsSection workspaceId="workspace" blueprintId={id} />
  </I18nProvider>,
));

describe.each(["compact", "full"] as const)("blueprint records: %s", (layout) => {
  it("renders metadata, keeps the pending row busy, and opens only on success", async () => {
    const load = deferred<typeof rows>();
    mocks.list.mockReturnValue(load.promise);
    if (layout === "compact") {
      await mount({ blueprints: [existing] });
      expect(mocks.list).not.toHaveBeenCalled();
      await toggle();
    } else await full();
    expect(mocks.list).toHaveBeenCalledWith("workspace", existing.id);
    expect(container.textContent).toContain("…");
    await act(async () => load.resolve(rows));
    const items = () => container.querySelectorAll<HTMLLIElement>('li[class~="group/record"]');
    const button = (i: number) => items()[i].querySelector("button")!;
    const [subject, status, source, date] = items()[0].children;
    expect(subject.textContent).toBe(row.subject);
    expect(subject.classList.contains(layout === "compact" ? "text-xs" : "text-sm")).toBe(true);
    expect(items()[0].classList.contains(layout === "compact" ? "py-1" : "py-1.5")).toBe(true);
    expect([status.textContent, status.getAttribute("title"), source.textContent, date.textContent]).toEqual([
      copy.recordStatusIncomplete, "Missing: owner, date", copy.recordSourceChat, new Date(row.updatedAt).toLocaleDateString(),
    ]);
    expect(items()[1].children[1].textContent).toBe(copy.recordStatusComplete);
    expect(items()[1].children[1].hasAttribute("title")).toBe(false);
    expect(button(0).getAttribute("aria-label")).toBe("Open the record Interview as a page");
    const open = deferred<{pageId: string}>();
    mocks.open.mockReturnValueOnce(open.promise);
    await act(async () => button(0).click());
    expect(mocks.open).toHaveBeenCalledWith("workspace", "r1");
    if (layout === "compact") {
      await toggle();
      expect(items()).toHaveLength(0);
      await toggle();
      expect(mocks.list).toHaveBeenCalledTimes(1);
    } else {
      const reload = deferred<typeof rows>();
      mocks.list.mockReturnValueOnce(reload.promise);
      await full("other");
      expect(button(0).disabled).toBe(true); // previous rows retained during fetch
      await act(async () => reload.resolve(rows));
    }
    expect([button(0).disabled, button(1).disabled]).toEqual([true, false]);
    expect(mocks.push).not.toHaveBeenCalled();
    await act(async () => open.resolve({pageId: "page"}));
    expect(mocks.push).toHaveBeenCalledWith("/w/workspace/p/page");
    expect(button(0).disabled).toBe(false);
    const dismiss = deferred<boolean>();
    mocks.dialog.mockReturnValueOnce(dismiss.promise);
    mocks.open.mockRejectedValueOnce(new Error("offline"));
    await act(async () => button(1).click());
    expect(mocks.dialog).toHaveBeenCalledWith({ title: copy.generateErrorTitle, description: copy.recordOpenPageFailed, confirmLabel: copy.generateErrorOk });
    expect(button(1).disabled).toBe(true);
    await act(async () => dismiss.resolve(true));
    expect(button(1).disabled).toBe(false);
    expect(mocks.push).toHaveBeenCalledTimes(1);
  });
});

it("retries failed library record loads on expansion, then retains even an empty result", async () => {
  mocks.list.mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]);
  await mount({ blueprints: [existing] });
  await toggle();
  expect(container.textContent).toContain(copy.recordsLoadFailed);
  await toggle(); await toggle();
  expect(container.textContent).toContain(copy.recordsEmpty);
  await toggle(); await toggle();
  expect(mocks.list).toHaveBeenCalledTimes(2);
});

it("ignores superseded editor loads and shows the current load failure inline", async () => {
  const stale = deferred<typeof rows>();
  mocks.list.mockReturnValueOnce(stale.promise).mockResolvedValueOnce([]);
  await full("first");
  await full("second");
  await act(async () => stale.reject(new Error("stale")));
  expect(container.querySelector("p")?.textContent).toBe(copy.recordsEmpty);
  mocks.list.mockRejectedValueOnce(new Error("offline"));
  await full("third");
  expect(container.querySelector("p")?.textContent).toBe(copy.recordsLoadFailed);
  expect(mocks.dialog).not.toHaveBeenCalled();
});

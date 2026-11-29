// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { OfficeCommand, PresentationSnapshot } from "@use-brian/office-model";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import type { Dictionary } from "@/lib/i18n/dictionaries";
import { PresentationEditor } from "../presentation-editor";
import { presentationFixture } from "./editor-fixtures";
import { officeCapabilityManifest } from "@use-brian/office-model";

const coveredCapabilities = ["richText", "hyperlink", "table", "image", "chart", "video", "theme", "master", "layout", "placeholder", "textBox", "basicShape", "connector", "zOrder", "speakerNotes", "slideReorder"].sort();
describe("[COMP:app-web/office-presentation-editor] Presentation editor", () => {
  it("renders every admitted object without reserving an empty properties column", () => {
    const html = renderToStaticMarkup(<I18nProvider locale="en" dict={en as unknown as Dictionary}><PresentationEditor snapshot={presentationFixture()} baseVersion={1} role="edit" suggestMode={false} onCommand={vi.fn()} /></I18nProvider>);
    for (const text of ["Slide", "Title", "Shape", en.office.connector, "Image", "Revenue", "Cell", en.office.video, "Notes"]) expect(html).toContain(text);
    expect(html).toContain('data-office-editor="presentation"');
    expect(html).toContain('data-properties-open="false"');
    expect(html).toContain('data-slide-thumbnail="true"');
    expect(html).toContain('data-presentation-slide-visual="true"');
    expect(html).toContain('viewBox="0 0 960 540"');
    expect(html).toContain('aspect-ratio:960 / 540');
    expect(html).toContain('container-type:inline-size');
    expect(html).toContain('data-presentation-object-visual="text"');
    expect(html).toContain('data-presentation-chart="bar"');
    expect(html).toContain('data-office-resource-image="loading"');
    expect(html.match(/font-family:&quot;Arial&quot;/g)?.length).toBeGreaterThan(1);
    expect(html).toContain('font-size:12px');
    expect(html).toContain("sans-serif");
    expect(html).not.toContain(`>${en.office.properties}<`);
  });

  it("keeps an explicit editor fixture for every editable Presentation capability", () => {
    const expected = officeCapabilityManifest.capabilities.filter((capability) => capability.disposition === "editable" && (capability.family === "shared" || capability.family === "presentation")).map((capability) => capability.id).sort();
    expect(coveredCapabilities).toEqual(expected);
  });
});

vi.mock("@/components/ui/confirm-dialog", () => ({ confirmDialog: vi.fn(async () => true) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLDivElement;
afterEach(() => { act(() => root?.unmount()); root = undefined; host?.remove(); });
function mount(onCommand: (command: OfficeCommand) => void) {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const initial = presentationFixture();
  initial.slides.push({ ...initial.slides[0], id: "second-slide", title: "Second", objects: [], readingOrder: [] });
  const render = (snapshot = initial, role: "edit" | "view" = "edit") => act(() => root!.render(<I18nProvider locale="en" dict={en as unknown as Dictionary}><PresentationEditor snapshot={snapshot} baseVersion={1} role={role} suggestMode={false} onCommand={onCommand} /></I18nProvider>));
  render();
  return { initial, render };
}
async function clickSlideAction(label: string) {
  await act(async () => { const button = [...host.querySelectorAll("button")].find(b => b.textContent === label || b.getAttribute("aria-label") === label); expect(button).toBeDefined(); button!.click(); });
}
function selectedSlide() { return host.querySelector('[data-slide-rail] button[aria-pressed="true"]')?.getAttribute("aria-label"); }
function deferred() { let resolve!: (value: boolean) => void; let reject!: (reason: Error) => void; const promise = new Promise<boolean>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
describe("presentation structural command admission", () => {
  it.each([en.office.newSlide, en.office.duplicateSlide])("selects %s only after acceptance AND delayed publication, retaining it on refresh", async label => {
    const gate = deferred(); const dispatch = vi.fn((_: OfficeCommand) => gate.promise);
    const { initial, render } = mount(dispatch);
    await clickSlideAction(label);
    expect(selectedSlide()).toBe("1: Slide");
    const command = dispatch.mock.calls[0]?.[0] as unknown as Extract<OfficeCommand, { kind: "addSlide" }>;
    await act(async () => gate.resolve(true));
    render(structuredClone(initial));
    expect(selectedSlide()).toBe("1: Slide");
    const published = { ...initial, slides: [...initial.slides, command.slide] };
    render(published);
    expect(selectedSlide()).toBe(`3: ${command.slide.title}`);
    expect((host.querySelector(`button[aria-label="${en.office.moveSlideUp}"]`) as HTMLButtonElement).disabled).toBe(false);
    render(structuredClone(published));
    expect(selectedSlide()).toBe(`3: ${command.slide.title}`);
  });
  it("waits for acceptance when publication arrives first", async () => {
    const gate = deferred(); const dispatch = vi.fn((_: OfficeCommand) => gate.promise);
    const { initial, render } = mount(dispatch); await clickSlideAction(en.office.newSlide);
    const command = dispatch.mock.calls[0][0] as Extract<OfficeCommand, { kind: "addSlide" }>;
    render({ ...initial, slides: [...initial.slides, command.slide] });
    expect(selectedSlide()).toBe("1: Slide");
    await act(async () => gate.resolve(true));
    expect(selectedSlide()).toBe(`3: ${command.slide.title}`);
  });
  it.each([en.office.newSlide, en.office.duplicateSlide, en.office.deleteSlide].flatMap(label => ["false", "reject", "throw"].map(failure => ({ label, failure }))))("retains selected slide on $label / $failure and advises refresh without replay", async ({ label, failure }) => {
    const dispatch = vi.fn(() => { if (failure === "throw") throw new Error("failed"); return failure === "reject" ? Promise.reject(new Error("failed")) : false; });
    mount(dispatch); await clickSlideAction("2: Second");
    await clickSlideAction(label);
    expect(selectedSlide()).toBe("2: Second");
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/refresh/i);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it.each(["navigate", "authority"])("cancels pending selection on %s", async reason => {
    const gate = deferred(); const dispatch = vi.fn((_: OfficeCommand) => gate.promise);
    const { initial, render } = mount(dispatch); await clickSlideAction(en.office.newSlide);
    const command = dispatch.mock.calls[0][0] as Extract<OfficeCommand, { kind: "addSlide" }>;
    if (reason === "navigate") await clickSlideAction("2: Second"); else render(initial, "view");
    await act(async () => gate.resolve(true));
    render({ ...initial, slides: [...initial.slides, command.slide] });
    expect(selectedSlide()).toBe(reason === "navigate" ? "2: Second" : "1: Slide");
  });
  it("preserves selection across refresh and repairs actual selected-slide removal", async () => {
    const { initial, render } = mount(vi.fn()); await clickSlideAction("2: Second");
    render(structuredClone(initial)); expect(selectedSlide()).toBe("2: Second");
    render({ ...initial, slides: [initial.slides[0]] }); expect(selectedSlide()).toBe("1: Slide");
  });
  it("keeps void callback compatibility while waiting for the published addition", async () => {
    const dispatch = vi.fn((_: OfficeCommand) => undefined);
    const { initial, render } = mount(dispatch); await clickSlideAction(en.office.newSlide);
    expect(selectedSlide()).toBe("1: Slide");
    const command = dispatch.mock.calls[0][0] as Extract<OfficeCommand, { kind: "addSlide" }>;
    render({ ...initial, slides: [...initial.slides, command.slide] });
    expect(selectedSlide()).toBe(`3: ${command.slide.title}`);
  });
  it("keeps the selected slide until accepted deletion is actually published", async () => {
    const gate = deferred(); const dispatch = vi.fn(() => gate.promise);
    const { initial, render } = mount(dispatch); await clickSlideAction("2: Second");
    await clickSlideAction(en.office.deleteSlide); expect(selectedSlide()).toBe("2: Second");
    await act(async () => gate.resolve(true));
    render(structuredClone(initial)); expect(selectedSlide()).toBe("2: Second");
    render({ ...initial, slides: [initial.slides[0]] }); expect(selectedSlide()).toBe("1: Slide");
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it.each(["local", "remote"])("selects the following survivor only on published middle-slide removal (%s)", async source => {
    const dispatch = vi.fn(() => true);
    const { initial, render } = mount(dispatch);
    const full = { ...initial, slides: [...initial.slides, { ...initial.slides[1], id: "third-slide", title: "Third" }] };
    render(full); await clickSlideAction("2: Second");
    if (source === "local") await clickSlideAction(en.office.deleteSlide);
    render(structuredClone(full)); expect(selectedSlide()).toBe("2: Second");
    render({ ...full, slides: [full.slides[0], full.slides[2]] });
    expect(selectedSlide()).toBe("2: Third");
    expect(dispatch).toHaveBeenCalledTimes(source === "local" ? 1 : 0);
  });
  it("repairs remote multi-selection without discarding surviving selected slides", async () => {
    const { initial, render } = mount(vi.fn());
    const full = { ...initial, slides: [...initial.slides, { ...initial.slides[1], id: "third-slide", title: "Third" }] };
    render(full); await clickSlideAction("2: Second");
    act(() => host.querySelector('button[aria-label="3: Third"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })));
    render({ ...full, slides: [full.slides[0], full.slides[1]] });
    expect(selectedSlide()).toBe("2: Second");
    expect(host.querySelectorAll('[data-slide-rail] button[aria-pressed="true"]')).toHaveLength(1);
  });
  it("does not switch away from a declined deletion", async () => {
    const dispatch = vi.fn(() => false); mount(dispatch); await clickSlideAction("2: Second");
    await clickSlideAction(en.office.deleteSlide);
    expect(confirmDialog).toHaveBeenCalled(); expect(selectedSlide()).toBe("2: Second");
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/refresh/i);
  });
});

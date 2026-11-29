// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyOfficeCommand, type OfficeCommand, type PdfSnapshot } from "@use-brian/office-model";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import type { Dictionary } from "@/lib/i18n/dictionaries";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { cssDeltaToPdf, pdfRectToCss } from "../pdf/geometry";

const api = vi.hoisted(() => ({
  readOfficePdfSource: vi.fn(async () => ({ bytes: new ArrayBuffer(8), validForMs: 30_000 })),
  getOfficeSnapshot: vi.fn(),
  submitOfficeCommand: vi.fn(async () => ({ snapshot: {}, seq: 3, baseVersion: 1 })),
  releaseOfficeArtifact: vi.fn(),
  readOfficeReleasedFile: vi.fn(),
  saveOfficePdfToFiles: vi.fn(),
  uploadPdfSessionImage: vi.fn(),
  admitPdfSessionImage: vi.fn(),
}));
const pdf = vi.hoisted(() => ({ getDocument: vi.fn() }));

vi.mock("@/lib/office/api", () => api);
vi.mock("@/lib/user", () => ({ getUserInfo: () => ({ id: "00000000-0000-4000-8000-000000000003" }) }));
vi.mock("@/components/ui/confirm-dialog", () => ({ confirmDialog: vi.fn(async () => true) }));
vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  getDocument: pdf.getDocument,
}));
vi.mock("../pdf/page-canvas", () => ({ PdfPageCanvas: ({ sourcePageIndex, document }: { sourcePageIndex: number; document: { testId: string } }) => <div data-test-pdf-canvas={sourcePageIndex} data-test-document={document.testId} /> }));

import { PdfEditor } from "../pdf-editor";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const id = (ordinal: number) => `00000000-0000-4000-8000-${String(ordinal).padStart(12, "0")}`;
const source = () => ({ bytes: new ArrayBuffer(8), validForMs: 30_000 });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function loadingTask(testId: string) {
  const document = { testId, destroy: vi.fn(async () => undefined) };
  const pending = deferred<typeof document>();
  return { document, pending, task: { promise: pending.promise, destroy: vi.fn(async () => { await document.destroy(); }) } };
}

function fixture(): PdfSnapshot {
  return {
    schemaVersion: 1, capabilityVersion: 1, artifactId: id(1), workspaceId: id(2), locale: "en-US", defaultLanguage: "en-US",
    templateVersionId: null, rootId: id(4), title: "Fictional form", resources: [], accessibility: { title: "Fictional form" }, family: "pdf",
    source: { fileId: id(5), sha256: "a".repeat(64), byteLength: 100, originalFileName: "fictional-form.example.pdf", pageCount: 2 },
    pages: [0, 1].map((sourcePageIndex) => ({
      id: id(10 + sourcePageIndex), sourcePageIndex, mediaBox: { x: 0, y: 0, width: 600, height: 800 }, cropBox: { x: 0, y: 0, width: 600, height: 800 }, rotation: 0 as const,
      fields: sourcePageIndex === 0 ? [{ id: id(20), originalName: "customer", label: "Customer", kind: "text" as const, readOnly: false, required: false, value: null, widgets: [{ id: id(21), pageId: id(10), rect: { x: 40, y: 700, width: 180, height: 24 } }] }] : [],
      overlays: [], placementTargets: [],
    })),
  };
}

describe("[COMP:app-web/office-pdf-editor] protected responsive PDF editor", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    api.readOfficePdfSource.mockReset().mockResolvedValue(source());
    api.releaseOfficeArtifact.mockReset(); api.saveOfficePdfToFiles.mockReset(); api.readOfficeReleasedFile.mockReset();
    api.getOfficeSnapshot.mockReset(); api.uploadPdfSessionImage.mockReset(); api.admitPdfSessionImage.mockReset(); api.submitOfficeCommand.mockClear();
    vi.mocked(confirmDialog).mockReset().mockResolvedValue(true);
    pdf.getDocument.mockReset().mockImplementation(() => {
      const load = loadingTask("default"); load.pending.resolve(load.document); return load.task;
    });
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    let next = 100;
    vi.stubGlobal("crypto", { randomUUID: vi.fn(() => id(next++)) });
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  async function mount(options: { role?: "view" | "edit"; expiresAt?: string; onCommand?: (command: unknown) => Promise<void>; snapshot?: PdfSnapshot; strict?: boolean } = {}) {
    const snapshot = options.snapshot ?? fixture();
    const onCommand = vi.fn(options.onCommand ?? (async () => undefined));
    const onReadback = vi.fn(async () => undefined);
    const editor = <I18nProvider locale="en" dict={en as unknown as Dictionary}><PdfEditor workspaceId={snapshot.workspaceId} snapshot={snapshot} seq={2} baseVersion={1} artifactVersion={1} expiresAt={options.expiresAt ?? "2099-01-01T00:00:00.000Z"} role={options.role ?? "edit"} onCommand={onCommand} onReadback={onReadback} onSelectTargets={vi.fn()} /></I18nProvider>;
    await act(async () => root.render(options.strict ? <StrictMode>{editor}</StrictMode> : editor));
    return { onCommand, onReadback };
  }

  function prepareImageAdmission() {
    const snapshot = fixture();
    snapshot.resources.push({ id: id(70), kind: "image", hash: "b".repeat(64), mime: "image/png", sensitivity: "confidential" });
    api.uploadPdfSessionImage.mockResolvedValue(id(71));
    api.admitPdfSessionImage.mockResolvedValue({ signatureResourceId: id(70), seq: 3 });
    api.getOfficeSnapshot.mockResolvedValue({ snapshot, seq: 8, baseVersion: 4 });
    return snapshot;
  }

  async function selectImage() {
    const input = host.querySelector('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File([new Uint8Array([1, 2, 3])], "fictional-qa.png", { type: "image/png" })], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  }

  async function openPhoneSheet(name: "pages" | "fields") {
    const actions = host.querySelector(`[aria-label="${en.office.pdf.mobileActions}"]`)!;
    const trigger = [...actions.querySelectorAll("button")].find(button => name === "fields" ? button.textContent === en.office.pdf.fields : button.textContent === "1/2");
    expect(trigger).toBeDefined();
    await act(async () => trigger!.click());
    return host.querySelector(`[data-pdf-phone-sheet="${name}"]`)!;
  }

  function sheetAction(sheet: Element, label: string) {
    const action = [...sheet.querySelectorAll("button")].find(button => button.textContent === label);
    expect(action).toBeDefined();
    return action!;
  }

  it("refreshes a clean text field when its canonical value changes", async () => {
    const snapshot = fixture(); snapshot.pages[0].fields[0].value = "Original";
    await mount({ snapshot });
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Customer"]')!;
    const updated = structuredClone(snapshot); updated.pages[0].fields[0].value = "Updated elsewhere";
    await mount({ snapshot: updated });
    expect(host.querySelector('input[aria-label="Customer"]')).toBe(input);
    expect(input.value).toBe("Updated elsewhere");
  });

  it("does not overwrite a canonical field update merely by focusing and blurring", async () => {
    const snapshot = fixture(); snapshot.pages[0].fields[0].value = "Original";
    await mount({ snapshot });
    const updated = structuredClone(snapshot); updated.pages[0].fields[0].value = "Updated elsewhere";
    const { onCommand } = await mount({ snapshot: updated });
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Customer"]')!;
    await act(async () => { input.focus(); input.blur(); });
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("keeps a real local text draft across canonical refreshes and commits it only on blur", async () => {
    const snapshot = fixture(); snapshot.pages[0].fields[0].value = "Original";
    await mount({ snapshot });
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Customer"]')!;
    await act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "0012");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const updated = structuredClone(snapshot); updated.pages[0].fields[0].value = "Updated elsewhere";
    const { onCommand } = await mount({ snapshot: updated });
    expect(input.value).toBe("0012");
    expect(onCommand).not.toHaveBeenCalled();
    await act(async () => input.blur());
    expect(onCommand).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "setPdfFieldValue", fieldId: id(20), value: "0012" }));
  });

  it("rotates the complete native form widget plane without shifting its center", async () => {
    const snapshot = fixture(); snapshot.pages[0].rotation = 90;
    await mount({ snapshot });
    const plane = host.querySelector<HTMLElement>('[data-pdf-field-plane]');
    expect(plane).not.toBeNull();
    expect(plane!.style.width).toBe("750%");
    expect(plane!.style.height).toBe(`${24 / 180 * 100}%`);
    expect(plane!.style.transform).toBe("translate(-50%, -50%) rotate(90deg)");
    expect(plane!.className).toContain("items-center");
  });

  it("reserves the global capture dock's trailing space instead of covering phone navigation", async () => {
    await mount();
    const actions = host.querySelector(`[aria-label="${en.office.pdf.mobileActions}"]`)!;
    expect(actions.className).toContain("right-24");
    expect(actions.className).not.toContain("inset-x-2");
    expect(actions.querySelector('[aria-label="Pages 1/2"]')).not.toBeNull();
  });

  it("saves successive copies at separate immutable paths instead of colliding with the first export", async () => {
    api.releaseOfficeArtifact.mockResolvedValue({ fileId: id(71), receipt: { status: "ready", pdf: { sha256: "a".repeat(64) } } });
    api.saveOfficePdfToFiles.mockResolvedValue({ fileId: id(72) });
    await mount();
    const save = [...host.querySelectorAll('button')].find(button => button.textContent === en.office.pdf.saveToFiles)!;
    await act(async () => save.click());
    await act(async () => save.click());
    const paths = api.saveOfficePdfToFiles.mock.calls.map(call => (call as unknown as [string, { path: string }])[1].path);
    expect(paths).toHaveLength(2);
    expect(new Set(paths).size).toBe(2);
    expect(paths.every(path => /^\/PDF exports\/[0-9a-f-]{36}\/Fictional form\.pdf$/.test(path))).toBe(true);
  });

  function sharedFieldFixture() {
    const snapshot = fixture();
    const field = snapshot.pages[0].fields[0];
    field.value = "Shared customer";
    field.widgets.push({ id: id(22), pageId: id(11), rect: { x: 40, y: 650, width: 180, height: 24 } });
    return snapshot;
  }

  it("renders a shared field's widget even when the field is declared on another page", async () => {
    await mount({ snapshot: sharedFieldFixture() });
    const sheet = await openPhoneSheet("pages");
    await act(async () => sheetAction(sheet, "Page 2").click());
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Customer"]')?.value).toBe("Shared customer");
  });

  it("offers every shared widget page once in field navigation", async () => {
    const { onCommand } = await mount({ snapshot: sharedFieldFixture() });
    const sheet = await openPhoneSheet("fields");
    const names = [...sheet.querySelectorAll('button')].map(button => button.textContent);
    expect(names.filter(name => name?.endsWith("Customer"))).toEqual(["1. Customer", "2. Customer"]);
    await act(async () => sheetAction(sheet, "2. Customer").click());
    expect(host.querySelector('[data-pdf-selected-page="2"]')).not.toBeNull();
    expect(onCommand).not.toHaveBeenCalled();
  });

  function optionListFixture(readOnly = false) {
    const snapshot = fixture();
    snapshot.pages[0].fields.push({ id: id(90), originalName: "options", label: "Options", kind: "option-list", readOnly, required: true, value: ["three"], allowedOptions: ["one", "two", "three"], widgets: [{ id: id(91), pageId: id(10), rect: { x: 40, y: 540, width: 180, height: 48 } }] });
    return snapshot;
  }

  it("allows arbitrary option-list selections rather than cycling through prefixes", async () => {
    const { onCommand } = await mount({ snapshot: optionListFixture() });
    const trigger = host.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Options"]')!;
    expect(trigger.getAttribute("aria-required")).toBe("true");
    expect(trigger.querySelector('[data-slot="select-value"]')?.textContent).toBe("three");
    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    const list = document.querySelector('[role="listbox"][aria-multiselectable="true"]')!;
    const option = [...list.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === "two")!;
    await act(async () => option.focus());
    await act(async () => {
      option.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onCommand).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "setPdfFieldValue", fieldId: id(90), value: ["two", "three"] }));
  });

  it.each(["view", "expired", "field"] as const)("keeps option lists non-editable for %s authority", async state => {
    await mount({ snapshot: optionListFixture(state === "field"), ...(state === "view" ? { role: "view" as const } : state === "expired" ? { expiresAt: "2000-01-01T00:00:00.000Z" } : {}) });
    expect(host.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Options"]')?.disabled).toBe(true);
  });

  function radioFixture(readOnly = false) {
    const snapshot = fixture();
    snapshot.pages[0].fields.push({ id: id(80), originalName: "plan", label: "Plan", kind: "radio", readOnly, required: true, value: "basic", allowedOptions: ["basic", "plus"], widgets: [
      { id: id(81), pageId: id(10), exportValue: "basic", rect: { x: 40, y: 600, width: 20, height: 20 } },
      { id: id(82), pageId: id(10), exportValue: "plus", rect: { x: 100, y: 600, width: 20, height: 20 } },
    ] });
    return snapshot;
  }

  it("renders radio widgets as one choice group using their explicit PDF export values", async () => {
    const { onCommand } = await mount({ snapshot: radioFixture() });
    const radios = host.querySelectorAll<HTMLInputElement>('input[type="radio"]');
    expect(radios).toHaveLength(2);
    expect(radios[0].name).toBe(radios[1].name);
    expect([radios[0].checked, radios[1].checked]).toEqual([true, false]);
    expect(radios[1].getAttribute("aria-label")).toBe("Plan: plus");
    await act(async () => radios[1].click());
    expect(onCommand).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "setPdfFieldValue", fieldId: id(80), value: "plus" }));
  });

  it.each(["view", "expired", "field"] as const)("keeps radio widgets non-editable for %s authority", async state => {
    const { onCommand } = await mount({ snapshot: radioFixture(state === "field"), ...(state === "view" ? { role: "view" as const } : state === "expired" ? { expiresAt: "2000-01-01T00:00:00.000Z" } : {}) });
    const radios = host.querySelectorAll<HTMLInputElement>('input[type="radio"]');
    expect([...radios].every(radio => radio.disabled)).toBe(true);
    await act(async () => radios[1].click());
    expect(onCommand).not.toHaveBeenCalled();
  });

  it.each(["image", "signature"] as const)("places an admitted %s against fresh canonical identity, not the pre-upload base", async kind => {
    prepareImageAdmission();
    const { onReadback } = await mount();
    if (kind === "signature") await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === en.office.pdf.addSignature)!.click());
    await selectImage();
    expect(api.getOfficeSnapshot).toHaveBeenCalledWith(id(1));
    expect(api.submitOfficeCommand).toHaveBeenCalledOnce();
    const [artifactId, seq, command, mode] = api.submitOfficeCommand.mock.calls[0] as unknown as [string, number, OfficeCommand, string];
    expect([artifactId, seq, mode]).toEqual([id(1), 8, "apply"]);
    expect(command.baseVersion).toBe(4);
    if (kind === "image") expect(command).toMatchObject({ kind: "addPdfOverlay", pageId: id(10), overlay: { resourceId: id(70) } });
    else {
      expect(command.kind).toBe("batch");
      if (command.kind !== "batch") throw new Error("Expected signature batch");
      expect(command.commands).toMatchObject([{ kind: "createPdfPlacementTarget", baseVersion: 4, target: { creationVersion: 4 } }, { kind: "placePdfSignature", baseVersion: 4, signatureResourceId: id(70) }]);
      expect(confirmDialog).toHaveBeenCalledOnce();
    }
    expect(onReadback).toHaveBeenCalledOnce();
  });

  it.each(["resource", "page"] as const)("does not place an image after its admitted %s disappears", async missing => {
    const admitted = prepareImageAdmission();
    if (missing === "resource") admitted.resources = []; else admitted.pages.shift();
    await mount(); await selectImage();
    expect(api.submitOfficeCommand).not.toHaveBeenCalled();
    expect(host.textContent).toContain(en.office.pdf.imageFailed);
  });

  it("does not continue an upload after edit authority changes, and unlocks the new editing epoch", async () => {
    prepareImageAdmission(); const pending = deferred<string>(); api.uploadPdfSessionImage.mockReturnValue(pending.promise);
    await mount(); await selectImage(); await mount({ role: "view" });
    await act(async () => pending.resolve(id(71)));
    expect(api.admitPdfSessionImage).not.toHaveBeenCalled();
    expect(api.submitOfficeCommand).not.toHaveBeenCalled();
    await mount({ role: "edit" });
    expect(([...host.querySelectorAll("button")].find(button => button.textContent === en.office.pdf.addText) as HTMLButtonElement).disabled).toBe(false);
  });

  it("does not place a signature after authority changes while confirmation is pending", async () => {
    prepareImageAdmission(); const confirmation = deferred<boolean>(); vi.mocked(confirmDialog).mockReturnValue(confirmation.promise);
    await mount();
    await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === en.office.pdf.addSignature)!.click());
    await selectImage(); expect(confirmDialog).toHaveBeenCalledOnce(); await mount({ role: "view" });
    await act(async () => confirmation.resolve(true));
    expect(api.submitOfficeCommand).not.toHaveBeenCalled();
  });

  it("honors cancellation after admitting a signature image", async () => {
    prepareImageAdmission(); vi.mocked(confirmDialog).mockResolvedValue(false); const { onReadback } = await mount();
    await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === en.office.pdf.addSignature)!.click());
    await selectImage();
    expect(api.submitOfficeCommand).not.toHaveBeenCalled(); expect(onReadback).toHaveBeenCalledOnce();
    expect(host.querySelector("[data-pdf-overlay-layer]")?.textContent).not.toContain(en.office.pdf.signatureGhost);
  });

  it("rotates annotation content with its source page without squeezing its text plane", async () => {
    const snapshot = fixture();
    snapshot.pages[0].rotation = 90;
    snapshot.pages[0].overlays = [{ id: id(60), pageId: id(10), kind: "text", text: "Reviewed", rect: { x: 40, y: 600, width: 140, height: 28 }, rotation: 0, zOrder: 0, creator: { type: "user", id: id(3) }, appearance: { fontSizePt: 11, color: "#111111", alignment: "start" } }];
    await mount({ snapshot });
    const content = host.querySelector<HTMLElement>("[data-pdf-overlay-content]")!;
    expect(content.textContent).toBe("Reviewed");
    expect(content.style.transform).toBe("translate(-50%, -50%) rotate(90deg)");
    expect(content.style.width).toBe("500%");
    expect(content.style.height).toBe("20%");
  });

  it("retains page navigation when container-width layout hides the desktop thumbnail rail", async () => {
    await mount();
    const nav = host.querySelector("[data-pdf-compact-pages]")!;
    const buttons = nav.querySelectorAll("button");
    expect(buttons[0].disabled).toBe(true);
    await act(async () => buttons[1].click());
    expect(host.querySelector("[data-pdf-selected-page]")!.getAttribute("data-pdf-selected-page")).toBe("2");
    expect(buttons[1].disabled).toBe(true);
    await act(async () => buttons[0].click());
    expect(host.querySelector("[data-pdf-selected-page]")!.getAttribute("data-pdf-selected-page")).toBe("1");
  });

  it.each(["text", "date"] as const)("edits %s annotations atomically without losing identity or geometry", async kind => {
    const snapshot = fixture();
    const overlay = { id: id(60), pageId: id(10), rect: { x: 40, y: 600, width: 180, height: 30 }, rotation: 0, zOrder: 0, creator: { type: "user" as const, id: id(3) }, appearance: { fontSizePt: 11, color: "#111111", alignment: "start" as const } };
    snapshot.pages[0].overlays = [kind === "text" ? { ...overlay, kind, text: "Old annotation" } : { ...overlay, kind, date: "2026-01-01" }];
    const { onCommand } = await mount({ snapshot });
    const oldValue = kind === "text" ? "Old annotation" : "2026-01-01";
    await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === oldValue)!.click());
    const input = host.querySelector(kind === "text" ? "textarea" : 'input[type="date"]') as HTMLInputElement | HTMLTextAreaElement;
    expect(input).not.toBeNull();
    const replacement = kind === "text" ? "Reviewed by QA" : "2026-12-31";
    await act(async () => {
      Object.getOwnPropertyDescriptor(kind === "text" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(input, replacement);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onCommand).not.toHaveBeenCalled();
    await act(async () => (input.closest("form")!.querySelector('button[type="submit"]') as HTMLButtonElement).click());
    const command = onCommand.mock.calls[0][0] as OfficeCommand;
    expect(command.kind).toBe("batch");
    if (command.kind !== "batch") throw new Error("Expected atomic annotation replacement");
    expect(command.expectedSnapshotHash).toMatch(/^[a-f0-9]{64}$/);
    expect(command.commands.map(item => item.kind)).toEqual(["removePdfOverlay", "addPdfOverlay"]);
    const updated = applyOfficeCommand(snapshot, command) as PdfSnapshot;
    expect(updated.pages[0].overlays).toEqual([{ ...snapshot.pages[0].overlays[0], [kind === "text" ? "text" : "date"]: replacement }]);
    expect(updated.source).toEqual(snapshot.source);
    expect(updated.pages[1]).toEqual(snapshot.pages[1]);
  });

  it.each(["view", "expired"] as const)("does not edit annotation content in a %s session", async state => {
    const snapshot = fixture();
    snapshot.pages[0].overlays = [{ id: id(60), pageId: id(10), kind: "text", text: "Read only", rect: { x: 40, y: 600, width: 180, height: 30 }, rotation: 0, zOrder: 0, creator: { type: "user", id: id(3) }, appearance: { fontSizePt: 11, color: "#111111", alignment: "start" } }];
    const { onCommand } = await mount({ snapshot, ...(state === "view" ? { role: "view" as const } : { expiresAt: "2000-01-01T00:00:00.000Z" }) });
    await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "Read only")!.click());
    expect(host.querySelector("textarea")!.disabled).toBe(true);
    expect((host.querySelector('form button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    expect(onCommand).not.toHaveBeenCalled();
  });

  it.each(["pages", "fields"] as const)("inserts canonical dates and checkmarks from the phone %s sheet", async name => {
    const { onCommand } = await mount();
    const sheet = await openPhoneSheet(name);
    for (const [label, kind] of [[en.office.pdf.addDate, "date"], [en.office.pdf.addCheckmark, "checkmark"]] as const) {
      await act(async () => sheetAction(sheet, label).click());
      expect(onCommand).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "addPdfOverlay", pageId: id(10), overlay: expect.objectContaining({ kind }) }));
    }
    expect(onCommand).toHaveBeenCalledTimes(2);
  });

  it.each(["view", "expired"] as const)("keeps phone insertion disabled for %s sessions", async state => {
    const { onCommand } = await mount(state === "view" ? { role: "view" } : { expiresAt: "2000-01-01T00:00:00.000Z" });
    const sheet = await openPhoneSheet("fields");
    for (const label of [en.office.pdf.addDate, en.office.pdf.addCheckmark]) {
      const action = sheetAction(sheet, label);
      expect(action.disabled).toBe(true);
      await act(async () => action.click());
    }
    expect(onCommand).not.toHaveBeenCalled();
  });

  it("prevents a second phone insertion while its command is pending", async () => {
    let finish!: () => void;
    const { onCommand } = await mount({ onCommand: () => new Promise(resolve => { finish = resolve; }) });
    const sheet = await openPhoneSheet("fields");
    await act(async () => sheetAction(sheet, en.office.pdf.addDate).click());
    const checkmark = sheetAction(sheet, en.office.pdf.addCheckmark);
    expect(checkmark.disabled).toBe(true);
    await act(async () => checkmark.click());
    expect(onCommand).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect(checkmark.disabled).toBe(false);
  });

  it("keeps the phone expiry countdown available before a sheet opens and marks expiry", async () => {
    vi.useFakeTimers();
    try {
      await mount({ expiresAt: new Date(Date.now() + 1_000).toISOString() });
      const expiry = host.querySelector("[data-pdf-phone-expiry]")!;
      expect(expiry).not.toBeNull();
      expect(expiry.textContent).toBe(en.office.pdf.expiresIn.replace("{time}", "0:00:01"));
      await act(async () => vi.advanceTimersByTime(1_000));
      expect(expiry.textContent).toBe(en.office.pdf.expired);
      const sheet = await openPhoneSheet("fields");
      expect(sheetAction(sheet, en.office.pdf.addDate).disabled).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("renders one selected page, desktop rails, phone actions, and canonical add commands", async () => {
    const { onCommand } = await mount();
    expect(host.querySelector("[data-pdf-editor]")?.getAttribute("data-phone-single-page")).toBe("true");
    expect(host.querySelectorAll("[data-pdf-selected-page]")).toHaveLength(1);
    expect(host.textContent).toContain(en.office.pdf.fields);
    const addText = [...host.querySelectorAll("button")].find((candidate) => candidate.textContent?.includes(en.office.pdf.addText)) as HTMLButtonElement;
    await act(async () => addText.click());
    expect(onCommand).toHaveBeenCalledWith(expect.objectContaining({ kind: "addPdfOverlay", pageId: id(10), overlay: expect.objectContaining({ kind: "text" }) }));
  });

  it("purges and refetches protected source bytes when the window regains focus", async () => {
    await mount();
    expect(api.readOfficePdfSource).toHaveBeenCalledTimes(1);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(api.readOfficePdfSource).toHaveBeenCalledTimes(2);
  });

  it.each(["focus", "visibility"] as const)("starts every %s refresh while source is still loading", async event => {
    vi.useFakeTimers();
    api.readOfficePdfSource.mockImplementation(() => new Promise(() => {}));
    await mount();
    for (let attempt = 2; attempt <= 3; attempt++) {
      await act(async () => {
        if (event === "focus") window.dispatchEvent(new Event("focus"));
        else {
          Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
          document.dispatchEvent(new Event("visibilitychange"));
        }
      });
      expect(api.readOfficePdfSource).toHaveBeenCalledTimes(attempt);
    }
  });

  it("ignores the cleaned-up StrictMode source read and leaves one renewal owner", async () => {
    vi.useFakeTimers();
    const obsolete = deferred<ReturnType<typeof source>>();
    api.readOfficePdfSource.mockReturnValueOnce(obsolete.promise);
    await mount({ strict: true });
    expect(api.readOfficePdfSource).toHaveBeenCalledTimes(2);
    expect(pdf.getDocument).toHaveBeenCalledTimes(1);
    await act(async () => obsolete.resolve(source()));
    expect(pdf.getDocument).toHaveBeenCalledTimes(1);
    api.readOfficePdfSource.mockImplementation(() => new Promise(() => {}));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(api.readOfficePdfSource).toHaveBeenCalledTimes(3);
    expect(host.querySelector("[data-test-pdf-canvas]")).toBeNull();
  });

  it("does not publish an old artifact after its replacement becomes ready", async () => {
    const obsolete = deferred<ReturnType<typeof source>>();
    api.readOfficePdfSource.mockReturnValueOnce(obsolete.promise);
    await mount();
    await mount({ snapshot: { ...fixture(), artifactId: id(900) } });
    expect(host.querySelector("[data-test-document=default]")).not.toBeNull();
    await act(async () => obsolete.resolve(source()));
    expect(pdf.getDocument).toHaveBeenCalledTimes(1);
    expect(host.querySelector("[data-test-document=default]")).not.toBeNull();
  });

  it("disposes a pending PDF.js task and ignores its late document after refresh", async () => {
    const obsolete = loadingTask("obsolete");
    pdf.getDocument.mockReturnValueOnce(obsolete.task);
    await mount();
    expect(host.querySelector("[data-test-pdf-canvas]")).toBeNull();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(obsolete.task.destroy).toHaveBeenCalledTimes(1);
    expect(host.querySelector("[data-test-document=default]")).not.toBeNull();
    await act(async () => obsolete.pending.resolve(obsolete.document));
    expect(host.querySelector("[data-test-document=obsolete]")).toBeNull();
    expect(host.querySelector("[data-test-document=default]")).not.toBeNull();
  });

  it("does not start PDF.js or renew after its pending source owner unmounts", async () => {
    vi.useFakeTimers();
    const obsolete = deferred<ReturnType<typeof source>>();
    api.readOfficePdfSource.mockReturnValueOnce(obsolete.promise);
    await mount();
    await act(async () => root.render(null));
    await act(async () => obsolete.resolve(source()));
    await act(async () => vi.advanceTimersByTimeAsync(31_000));
    expect(pdf.getDocument).not.toHaveBeenCalled();
    expect(api.readOfficePdfSource).toHaveBeenCalledTimes(1);
  });

  it("disposes a PDF.js task when its editor unmounts before parsing completes", async () => {
    vi.useFakeTimers();
    const obsolete = loadingTask("unmounted");
    pdf.getDocument.mockReturnValueOnce(obsolete.task);
    await mount();
    await act(async () => root.render(null));
    expect(obsolete.task.destroy).toHaveBeenCalledTimes(1);
    await act(async () => obsolete.pending.resolve(obsolete.document));
    await act(async () => vi.advanceTimersByTimeAsync(31_000));
    expect(host.querySelector("[data-test-pdf-canvas]")).toBeNull();
    expect(api.readOfficePdfSource).toHaveBeenCalledTimes(1);
  });

  it("clears a ready artifact while its replacement source is pending", async () => {
    await mount();
    const task = pdf.getDocument.mock.results[0].value;
    api.readOfficePdfSource.mockImplementation(() => new Promise(() => {}));
    await mount({ snapshot: { ...fixture(), artifactId: id(900) } });
    expect(task.destroy).toHaveBeenCalledTimes(1);
    expect(host.querySelector("[data-test-pdf-canvas]")).toBeNull();
    expect(host.querySelector(`[aria-label="${en.office.pdf.sourceLoading}"]`)).not.toBeNull();
  });

  it("keeps the latest refusal when an obsolete PDF.js task completes", async () => {
    const obsolete = loadingTask("obsolete");
    pdf.getDocument.mockReturnValueOnce(obsolete.task);
    await mount();
    api.readOfficePdfSource.mockRejectedValue(new Error("current refusal"));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector(`[aria-label="${en.office.pdf.sourceFailed}"]`)).not.toBeNull();
    await act(async () => obsolete.pending.resolve(obsolete.document));
    expect(host.querySelector("[data-test-pdf-canvas]")).toBeNull();
    expect(host.querySelector(`[aria-label="${en.office.pdf.sourceFailed}"]`)).not.toBeNull();
  });

  it("keeps the latest successful document when an obsolete read rejects", async () => {
    const obsolete = deferred<ReturnType<typeof source>>();
    api.readOfficePdfSource.mockReturnValueOnce(obsolete.promise);
    await mount();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector("[data-test-document=default]")).not.toBeNull();
    await act(async () => obsolete.reject(new Error("obsolete refusal")));
    expect(host.querySelector("[data-test-document=default]")).not.toBeNull();
    expect(host.querySelector(`[aria-label="${en.office.pdf.sourceFailed}"]`)).toBeNull();
  });

  it("purges a ready document on lease renewal and preserves denial", async () => {
    vi.useFakeTimers();
    api.readOfficePdfSource.mockResolvedValueOnce({ ...source(), validForMs: 500 });
    await mount();
    expect(host.querySelector("[data-test-pdf-canvas]")).not.toBeNull();
    api.readOfficePdfSource.mockRejectedValue(new Error("source unavailable"));
    await act(async () => vi.advanceTimersByTimeAsync(501));
    expect(api.readOfficePdfSource).toHaveBeenCalledTimes(2);
    expect(host.querySelector("[data-test-pdf-canvas]")).toBeNull();
    expect(host.querySelector(`[aria-label="${en.office.pdf.sourceFailed}"]`)).not.toBeNull();
  });

  it("expires a source lease while PDF.js is pending and cannot resurrect that task", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
    const obsolete = loadingTask("expired");
    pdf.getDocument.mockReturnValueOnce(obsolete.task);
    api.readOfficePdfSource.mockResolvedValueOnce({ ...source(), validForMs: 500 });
    await mount();
    api.readOfficePdfSource.mockImplementation(() => new Promise(() => {}));
    await act(async () => vi.advanceTimersByTimeAsync(501));
    expect(api.readOfficePdfSource).toHaveBeenCalledTimes(2);
    expect(obsolete.task.destroy).toHaveBeenCalledTimes(1);
    await act(async () => obsolete.pending.resolve(obsolete.document));
    expect(host.querySelector("[data-test-document=expired]")).toBeNull();
  });

  it("maps rotated overlay geometry and pointer deltas in the canonical point plane", () => {
    const page = fixture().pages[0];
    expect(pdfRectToCss(page, { x: 60, y: 80, width: 120, height: 160 })).toEqual({ left: 0.1, top: 0.7, width: 0.2, height: 0.2 });
    expect(cssDeltaToPdf(page, 60, 80, 600, 800)).toEqual({ x: 60, y: -80 });
    expect(pdfRectToCss({ ...page, rotation: 90 }, { x: 60, y: 80, width: 120, height: 160 })).toEqual({ left: 0.1, top: 0.1, width: 0.2, height: 0.2 });
  });
});

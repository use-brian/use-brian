/** @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_LEVEL_ASSISTANT_ID } from "@use-brian/shared";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
const mocks = vi.hoisted(() => ({ list: vi.fn(), upload: vi.fn(), import: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("../office-topbar", () => ({ OfficeTopbar: () => null }));
vi.mock("@/lib/office/api", async original => ({ ...await original<Record<string, unknown>>(), listOfficeImportSources: mocks.list, uploadOfficeSource: mocks.upload, importOfficeArtifact: mocks.import }));
import { OfficeImport } from "../office-import";
import { OfficeApiError } from "@/lib/office/api";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
const source = { id: "source", name: "Budget.xlsx", title: "Budget", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", sensitivity: "confidential" };
async function render(workspaceId = "workspace") {
  await act(async () => root.render(<I18nProvider locale="en" dict={en}><OfficeImport workspaceId={workspaceId} /></I18nProvider>));
}
function sourcePicker() {
  return host.querySelector<HTMLButtonElement>('#office-import-source[role="combobox"]')!;
}
async function selectSource() {
  const trigger = sourcePicker();
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === "Budget (Confidential)")!;
  await act(async () => option.focus());
  await act(async () => {
    option.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
}
async function submit() {
  await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
}
async function upload() {
  await act(async () => {
    const input = host.querySelector<HTMLInputElement>('[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [new File(["doc"], "Device.docx")] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.list.mockResolvedValue([source]);
  mocks.import.mockResolvedValue({ artifactId: "created", jobId: "job" });
  mocks.upload.mockResolvedValue({ fileId: "uploaded", family: "document" });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("[COMP:app-web/office-import] Office import", () => {
  it("uses source MIME, the primary assistant, inherited classification and returned artifact", async () => {
    await render();
    expect(host.textContent).toContain(en.office.importDeviceNotice);
    expect(sourcePicker().getAttribute("aria-labelledby")).toBe("office-import-source-label");
    expect(host.querySelector("#office-import-source-label")!.textContent).toBe(en.office.importExisting);
    expect(host.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled).toBe(true);
    await selectSource();
    expect(sourcePicker().querySelector('[data-slot="select-value"]')?.textContent).toBe("Budget (Confidential)");
    await submit();
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(mocks.import).toHaveBeenCalledWith({ workspaceId: "workspace", assistantId: APP_LEVEL_ASSISTANT_ID, family: "spreadsheet", sourceFileId: "source", title: "Budget", idempotencyKey: expect.any(String) });
    expect(mocks.push).toHaveBeenCalledWith("/w/workspace/office/created");
    await submit(); expect(mocks.import).toHaveBeenCalledTimes(1);
  });
  it("uploads a shared Internal copy without inventing classification controls", async () => {
    await render(); await selectSource(); await upload(); await submit();
    expect(sourcePicker().querySelector('[data-slot="select-value"]')?.textContent).toBe(en.office.importChooseSource);
    expect(mocks.upload).toHaveBeenCalledWith("workspace", expect.any(File));
    expect(mocks.import).toHaveBeenCalledWith(expect.objectContaining({ family: "document", sourceFileId: "uploaded", title: "Device" }));
    expect(mocks.import.mock.calls[0][0]).not.toHaveProperty("sensitivity");
  });
  it("locks duplicate events synchronously and reuses upload and idempotency key on retry", async () => {
    let reject!: (reason: Error) => void;
    mocks.import.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    await render(); await upload();
    await act(async () => {
      const form = host.querySelector("form")!;
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(mocks.import).toHaveBeenCalledTimes(1);
    expect(host.querySelector("fieldset")!.disabled).toBe(true);
    expect(sourcePicker().disabled).toBe(true);
    await act(async () => reject(new Error("offline")));
    expect(host.querySelector('[role="alert"]')!.textContent).toBe(en.office.importFailed);
    expect(host.querySelector("fieldset")!.disabled).toBe(false);
    await submit();
    expect(mocks.upload).toHaveBeenCalledTimes(1);
    expect(mocks.import.mock.calls[1][0].idempotencyKey).toBe(mocks.import.mock.calls[0][0].idempotencyKey);
  });
  it.each([[503, "importUnavailable"], [403, "importSourceUnavailable"], [422, "importSourceUnavailable"]] as const)("shows a useful error for %s", async (status, key) => {
    mocks.import.mockRejectedValue(new OfficeApiError("server_code", status));
    await render(); await selectSource(); await submit();
    expect(host.querySelector('[role="alert"]')!.textContent).toBe(en.office[key]);
    expect(host.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled).toBe(false);
  });
  it("retries a failed source list independently of uploads", async () => {
    mocks.list.mockRejectedValueOnce(new Error("offline"));
    await render();
    expect(host.textContent).toContain(en.office.importSourcesFailed);
    const retry = [...host.querySelectorAll("button")].find(button => button.textContent === en.office.importRetrySources)!;
    await act(async () => retry.click());
    await selectSource(); expect(host.querySelector<HTMLInputElement>('#office-import-title')!.value).toBe("Budget");
  });
  it("leaves device upload available when there are no existing files", async () => {
    mocks.list.mockResolvedValue([]);
    await render();
    expect(sourcePicker().disabled).toBe(true);
    expect(host.textContent).toContain(en.office.importNoSources);
    expect(host.querySelector<HTMLInputElement>('[type="file"]')!.disabled).toBe(false);
    await upload(); await submit();
    expect(mocks.import).toHaveBeenCalledWith(expect.objectContaining({ sourceFileId: "uploaded" }));
  });
  it("does not navigate after unmount or leak a pending import into a different workspace", async () => {
    let resolve!: (value: { artifactId: string }) => void;
    mocks.import.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    await render(); await selectSource(); await submit();
    await render("other");
    await act(async () => resolve({ artifactId: "old-artifact" }));
    expect(mocks.push).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled).toBe(true);
    expect(mocks.list).toHaveBeenLastCalledWith("other");
  });
  it("does not start an import if an upload resolves after leaving the page", async () => {
    let resolve!: (value: { fileId: string; family: string }) => void;
    mocks.upload.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    await render(); await upload(); await submit(); await render("other");
    await act(async () => resolve({ fileId: "late-upload", family: "document" }));
    expect(mocks.import).not.toHaveBeenCalled();
  });
});

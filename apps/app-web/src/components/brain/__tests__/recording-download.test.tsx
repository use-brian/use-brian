// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrainRow } from "@/lib/api/brain";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import { resetSurfaceCache } from "@/lib/surface-cache";
import { WorkspaceContextProvider } from "@/lib/workspace-context";
import { BrainDetailDrawer } from "../detail-drawer";

const { http } = vi.hoisted(() => ({ http: vi.fn() }));
vi.mock("@/lib/auth-fetch", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/auth-fetch")>(),
  authFetch: http,
}));
vi.mock("../entry-thread", () => ({ EntryThread: () => <input aria-label="Question draft" /> }));

const workspaceId = "11111111-1111-4111-8111-111111111111";
const row: BrainRow = {
  id: "22222222-2222-4222-8222-222222222222",
  kind: "files",
  name: "Recording.webm",
};
const signedUrl = "https://files.example.test/recording?signature=fixture";
const downloadPath = `/api/doc-files/${workspaceId}/${row.id}/download`;
const previewPath = `/api/brain-inbox/${workspaceId}/workspace_file/${row.id}/content`;
const labels = en.brainPage.detailDrawer.filePreview;

let host: HTMLDivElement;
let root: Root;
let savedName: string | undefined;
let savedUrl: string | undefined;
let target: string | undefined;

function downloadButton() {
  const button = [...host.querySelectorAll("button")].find((entry) => entry.textContent === labels.download);
  expect(button).toBeDefined();
  return button!;
}

async function render(recording: BrainRow, viewer = "viewer") {
  await act(async () => root.render(
    <I18nProvider locale="en" dict={en}>
      <WorkspaceContextProvider value={{ workspaceId, name: "Fixture", role: "member", clearance: "internal", me: { id: viewer } }}>
        <BrainDetailDrawer row={recording} workspaceId={workspaceId} onClose={() => {}} />
      </WorkspaceContextProvider>
    </I18nProvider>,
  ));
}

function downloadTicket() {
  return { url: signedUrl, fileName: row.name, expiresAt: new Date(Date.now() + 60_000).toISOString() };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = vi.fn(() => "blob:recording-fixture");
    static revokeObjectURL = vi.fn();
  });
  savedName = undefined;
  savedUrl = undefined;
  target = undefined;
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    savedName = this.download;
    savedUrl = this.href;
    target = this.target;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetSurfaceCache();
  http.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function stubRecording(download: (format: "original" | "audio") => object, mime = "audio/webm") {
  http.mockImplementation(async (url: string) => {
    if (url.endsWith(downloadPath)) return download("original");
    if (url.endsWith(`${downloadPath}?format=audio`)) return download("audio");
    if (url.endsWith(previewPath)) return new Promise(() => {});
    if (url.endsWith(`/workspace_file/${row.id}`)) {
      return { ok: true, json: async () => ({
        id: row.id,
        workspaceId,
        primitive: "workspace_file",
        createdAt: "2026-01-01T00:00:00Z",
        createdByAssistantId: null,
        verifiedAt: null,
        verifiedByUserId: null,
        body: { name: row.name, mime_type: mime, sensitivity: "internal", size_bytes: 1_572_864 },
      }) };
    }
    return { ok: false, status: 404 };
  });
}

describe("[COMP:app-web/brain-detail-drawer] [COMP:app-web/original-download] recording download", () => {
  it("opens on Details, keeps the recording actions visible and retains the Assistant draft", async () => {
    stubRecording(() => ({ ok: true, json: async () => downloadTicket() }));
    await render(row);

    const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      en.brainPage.detailDrawer.recording.details,
      en.brainPage.detailDrawer.recording.assistant,
    ]);
    const [detailsTab, assistantTab] = tabs;
    const fileDetails = document.getElementById(detailsTab.getAttribute("aria-controls")!)!;
    const assistantPanel = document.getElementById(assistantTab.getAttribute("aria-controls")!)!;
    expect(detailsTab.getAttribute("aria-selected")).toBe("true");
    expect(fileDetails.hidden).toBe(false);
    expect(assistantPanel.hidden).toBe(true);
    expect(host.querySelector("details")).toBeNull();
    const transcribe = [...host.querySelectorAll("button")].find((button) =>
      button.textContent === en.brainPage.detailDrawer.fileReingest.mediaAction,
    );
    expect(transcribe).toBeDefined();
    expect(downloadButton().compareDocumentPosition(transcribe!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(transcribe!.compareDocumentPosition(detailsTab) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(fileDetails.textContent).toContain(en.memoriesReview.confirm);
    expect(fileDetails.textContent).toContain(en.brainPage.detailDrawer.provenanceHeading);
    expect(fileDetails.textContent).toContain("1.5 MB");

    await act(async () => assistantTab.click());
    expect(assistantPanel.hidden).toBe(false);
    expect(fileDetails.hidden).toBe(true);
    expect(downloadButton().closest('[role="tabpanel"]')).toBeNull();
    const draft = assistantPanel.querySelector<HTMLInputElement>('input[aria-label="Question draft"]')!;
    draft.value = "Keep this draft";
    await act(async () => detailsTab.click());
    await act(async () => assistantTab.click());
    expect(assistantPanel.querySelector('input[aria-label="Question draft"]')).toBe(draft);
    expect(draft.value).toBe("Keep this draft");
  });

  it("hands the original URL and filename to the browser without loading preview or bytes", async () => {
    let finishTicket!: (ticket: ReturnType<typeof downloadTicket>) => void;
    const pending = new Promise<ReturnType<typeof downloadTicket>>((resolve) => { finishTicket = resolve; });
    const blob = vi.fn();
    stubRecording(() => ({ ok: true, json: () => pending, blob }));
    await render(row);

    expect(downloadButton().disabled).toBe(false);
    expect(http.mock.calls.some(([url]) => url.includes(previewPath) || url.includes(downloadPath))).toBe(false);

    await act(async () => downloadButton().click());
    expect(downloadButton().disabled).toBe(true);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(labels.preparingDownload);
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
    await act(async () => finishTicket(downloadTicket()));

    expect(blob).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(savedUrl).toBe(signedUrl);
    expect(savedName).toBe(row.name);
    expect(downloadButton().disabled).toBe(false);
  });

  it("keeps the download available for retry after a failed read", async () => {
    const download = vi.fn()
      .mockReturnValueOnce({ ok: false, status: 503 })
      .mockReturnValue({ ok: true, json: async () => downloadTicket() });
    stubRecording(download);
    await render(row);

    await act(async () => downloadButton().click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(en.chat.fileAttachments.downloadFailed);
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
    await act(async () => downloadButton().click());

    expect(download).toHaveBeenCalledTimes(2);
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("offers downloads for files that have no inline preview", async () => {
    stubRecording(() => ({ ok: true, json: async () => downloadTicket() }), "application/octet-stream");
    await render(row);
    expect(downloadButton().disabled).toBe(false);
    expect(http.mock.calls.some(([url]) => url.includes(previewPath))).toBe(false);
  });

  it.each([
    { format: "original", choice: labels.downloadOriginal, fileName: row.name, path: downloadPath },
    { format: "audio", choice: labels.downloadAudioOnly, fileName: "Recording.m4a", path: `${downloadPath}?format=audio` },
  ])("requests the $format download when chosen for a stored video", async ({ choice, fileName, format, path }) => {
    stubRecording(() => ({ ok: true, json: async () => ({ ...downloadTicket(), fileName }) }), "video/webm");
    await render(row);

    await act(async () => downloadButton().click());
    const menuItems = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(menuItems.map((item) => item.textContent)).toEqual([labels.downloadOriginal, labels.downloadAudioOnly]);
    expect(http.mock.calls.some(([url]) => url.includes(previewPath) || url.includes(downloadPath))).toBe(false);

    await act(async () => menuItems.find((item) => item.textContent === choice)!.click());
    const downloadRequests = http.mock.calls.filter(([url]) => url.includes(downloadPath));
    expect(downloadRequests).toHaveLength(1);
    const requestUrl = new URL(downloadRequests[0][0], window.location.href);
    expect(requestUrl.pathname + requestUrl.search).toBe(path);
    expect(savedName).toBe(fileName);
    expect(savedUrl).toBe(signedUrl);
    expect(target).toBe(format === "audio" ? "_blank" : "");
  });

  it("does not hand off a ticket returned after the viewer changes", async () => {
    let finishTicket!: (ticket: ReturnType<typeof downloadTicket>) => void;
    const pending = new Promise<ReturnType<typeof downloadTicket>>((resolve) => { finishTicket = resolve; });
    stubRecording(() => ({ ok: true, json: () => pending }));
    await render(row);
    await act(async () => downloadButton().click());
    await render(row, "next-viewer");
    await act(async () => finishTicket(downloadTicket()));
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
  });
});

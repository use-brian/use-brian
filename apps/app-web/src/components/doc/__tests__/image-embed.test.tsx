// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nProvider } from "@/lib/i18n/client";
import { WorkspaceContextProvider } from "@/lib/workspace-context";
import { invalidateSurfaceCache, resetSurfaceCache } from "@/lib/surface-cache";
import { en } from "@/lib/i18n/dictionaries/en";

(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true;

// Both durable and temporary refs return authenticated, lifetime-bound bytes.
const mockAuthFetch = vi.fn();
vi.mock("@/lib/auth-fetch", () => ({
  authFetch: (...args: unknown[]) => mockAuthFetch(...args),
}));

vi.mock("@/lib/api/workspaces",()=>({updateWorkspacePickerPreferences:vi.fn(async()=>{})}));

import { BlockImage } from "../block-image";
import { BlockFile } from "../block-file";

/** Image and file blocks render authorized bytes as object URLs.
 * [COMP:app-web/image-embed]
 */
describe("[COMP:app-web/image-embed] Durable image/file embed render", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetSurfaceCache();mockAuthFetch.mockReset();
    vi.stubGlobal("URL", class extends URL {static createObjectURL=(blob: Blob)=>`blob:fixture/${blob.type}`; static revokeObjectURL=vi.fn();});
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();resetSurfaceCache();vi.unstubAllGlobals();
  });

  function mount(node: React.ReactNode) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root.render(
        <I18nProvider locale="en" dict={en}>
          <WorkspaceContextProvider value={{workspaceId:"ws_1",name:"Fixture",role:"member",clearance:"internal",me:{id:"viewer"}}}>{node}</WorkspaceContextProvider>
        </I18nProvider>,
      ),
    );
  }

  const wsRef = {
    bucket: "workspace_files",
    path: "wf_1",
    mimeType: "image/png",
    sizeBytes: 4,
    name: "shot.png",
  };

  it("renders the picker affordance when the image block has no ref yet", () => {
    mount(
      <BlockImage
        block={{ kind: "image", id: "b1", ref: null }}
        blockId="b1"
        workspaceId="ws_1"
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain(en.docPage.mediaBlock.uploadImage);
  });

  it("renders an image at a local object URL after an authorized byte read", async () => {
    mockAuthFetch.mockResolvedValueOnce({
      ok: true,
      headers: new Headers({"X-Brian-Media-Valid-For-Ms":"30000"}),
      blob: async () => new Blob(["fixture"], {type:"image/png"}),
    });
    mount(
      <BlockImage
        block={{ kind: "image", id: "b1", ref: wsRef }}
        blockId="b1"
        workspaceId="ws_1"
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    // The Bearer-only endpoint is fetched with authentication, never used as src.
    expect(mockAuthFetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/doc-files/ws_1/wf_1?redirect=0"),
      {cache:"no-store"},
    );
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe("blob:fixture/image/png");
  });

  function mediaResponse(mime: string) {
    return {
      ok: true,
      headers: new Headers({ "X-Brian-Media-Valid-For-Ms": "30000" }),
      blob: async () => new Blob(["fixture"], { type: mime }),
    };
  }

  async function mountFile(name: string, mime: string, bucket = "workspace_files") {
    const onChange = vi.fn();
    mount(
      <BlockFile
        block={{ kind: "file", id: "f1", ref: { ...wsRef, path: "wf_2", bucket, mimeType: mime, name } }}
        blockId="f1" workspaceId="ws_1" readOnly onChange={onChange}
      />,
    );
    await act(async () => {});
    return onChange;
  }

  async function togglePreview() {
    const button = container.querySelector<HTMLButtonElement>("button[aria-expanded]");
    expect(button).not.toBeNull();
    await act(async () => button!.click());
    return button!;
  }

  describe("[COMP:app-web/block-file] Page attachment previews", () => {
    it.each(["workspace_files", "file_cache"])("opens and closes the PDF from %s in a read-only Page", async bucket => {
      mockAuthFetch.mockResolvedValue(mediaResponse("application/pdf"));
      const onChange = await mountFile("proposal.pdf", "application/pdf", bucket);
      const download = container.querySelector<HTMLAnchorElement>("a[download]");
      expect(download?.download).toBe("proposal.pdf");
      expect(download?.href).toBe("blob:fixture/application/pdf");
      expect(container.querySelector("iframe")).toBeNull();

      const button = await togglePreview();
      expect(button.getAttribute("aria-expanded")).toBe("true");
      expect(container.querySelector("iframe")?.title).toBe("proposal.pdf");
      expect(container.querySelector("iframe")?.src).toBe(download?.href);
      expect(mockAuthFetch).toHaveBeenCalledTimes(1);

      await togglePreview();
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(container.querySelector("iframe")).toBeNull();
      expect(onChange).not.toHaveBeenCalled();
    });

    it.each([
      ["photo.png", "image/png", "img"],
      ["note.txt", "text/plain;charset=utf-8", "iframe[sandbox]"],
      ["memo.mp3", "audio/mpeg", "audio[controls]"],
      ["clip.mp4", "video/mp4", "video[controls]"],
    ])("previews %s through its native renderer", async (name, mime, selector) => {
      mockAuthFetch.mockResolvedValue(mediaResponse(mime));
      await mountFile(name, mime);
      await togglePreview();
      expect(container.querySelector(selector)?.getAttribute("src")).toBe(`blob:fixture/${mime}`);
    });

    it("chooses the renderer from the actual response and keeps unsupported files downloadable", async () => {
      mockAuthFetch.mockResolvedValue(mediaResponse("text/html"));
      await mountFile("notes.pdf", "application/pdf");
      expect(container.querySelector("button[aria-expanded]")).toBeNull();
      expect(container.querySelector("iframe")).toBeNull();
      expect(container.querySelector<HTMLAnchorElement>("a[download]")?.download).toBe("notes.pdf");
    });

    it.each(["workspace_files", "file_cache"])("requests an Office rendition only on expansion for %s and downloads the original", async bucket => {
      const mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      mockAuthFetch.mockResolvedValueOnce(mediaResponse(mime)).mockResolvedValueOnce(mediaResponse("application/pdf"));
      await mountFile("draft.docx", mime, bucket);
      expect(mockAuthFetch).toHaveBeenCalledTimes(1);
      await togglePreview();
      expect(mockAuthFetch).toHaveBeenCalledTimes(2);
      expect(container.querySelector("iframe")?.src).toBe("blob:fixture/application/pdf");
      const download = container.querySelector<HTMLAnchorElement>("a[download]");
      expect(download?.href).toBe(`blob:fixture/${mime}`);
      expect(download?.download).toBe("draft.docx");
    });

    it("requests a verified PDF rendition for a generic binary upload named .pdf", async () => {
      mockAuthFetch.mockResolvedValueOnce(mediaResponse("application/octet-stream")).mockResolvedValueOnce(mediaResponse("application/pdf"));
      await mountFile("brief.PDF", "application/octet-stream");
      await togglePreview();
      expect(container.querySelector("iframe")?.src).toBe("blob:fixture/application/pdf");
      expect(container.querySelector<HTMLAnchorElement>("a[download]")?.href).toBe("blob:fixture/application/octet-stream");
    });

    it("keeps the original download when conversion is unavailable", async () => {
      mockAuthFetch.mockResolvedValueOnce(mediaResponse("application/msword")).mockResolvedValueOnce({ ok: false, status: 503 });
      await mountFile("draft.doc", "application/msword");
      await togglePreview();
      expect(container.querySelector("iframe")).toBeNull();
      expect(container.querySelector('[role="status"]')?.textContent).toBe(en.docPage.mediaBlock.previewUnavailable);
      expect(container.querySelector<HTMLAnchorElement>("a[download]")?.download).toBe("draft.doc");
      mockAuthFetch.mockResolvedValueOnce(mediaResponse("application/pdf"));
      const retry = [...container.querySelectorAll("button")].find(button => button.textContent === en.docPage.mediaBlock.retryPreview);
      expect(retry).toBeDefined();
      await act(async () => retry!.click());
      expect(container.querySelector("iframe")?.src).toBe("blob:fixture/application/pdf");
    });

    it("removes an expanded PDF and its download on loss of access", async () => {
      mockAuthFetch.mockResolvedValueOnce(mediaResponse("application/pdf")).mockResolvedValue({ ok: false, status: 403 });
      await mountFile("details.pdf", "application/pdf");
      await togglePreview();
      expect(container.querySelector("iframe")).not.toBeNull();
      await act(async () => invalidateSurfaceCache("doc-media:"));
      expect(container.querySelector("iframe")).toBeNull();
      expect(container.querySelector("a[download]")).toBeNull();
      expect(container.querySelector('[role="status"]')?.textContent).toBe(en.docPage.mediaBlock.previewUnavailable);
    });
  });

  it("resolves a legacy file_cache image ref through authenticated expiring bytes", async () => {
    mockAuthFetch.mockResolvedValueOnce({
      ok: true,
      headers: new Headers({"X-Brian-Media-Valid-For-Ms":"30000"}),
      blob: async () => new Blob(["fixture"],{type:"image/png"}),
    });
    mount(
      <BlockImage
        block={{
          kind: "image",
          id: "b1",
          ref: {
            bucket: "file_cache",
            path: "fc_1",
            mimeType: "image/png",
            sizeBytes: 4,
            name: "legacy.png",
          },
        }}
        blockId="b1"
        workspaceId="ws_1"
      />,
    );
    // Let the authenticated byte read settle, then flush React effects.
    await act(async () => {
      await Promise.resolve();
    });
    // Read against the correct id and workspace, never handed a capability.
    expect(mockAuthFetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/files/fc_1/preview?workspaceId=ws_1"),
      {cache:"no-store"},
    );
    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("blob:fixture/image/png");
  });
});

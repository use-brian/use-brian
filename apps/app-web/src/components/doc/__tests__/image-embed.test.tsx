// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nProvider } from "@/lib/i18n/client";
import { WorkspaceContextProvider } from "@/lib/workspace-context";
import { resetSurfaceCache } from "@/lib/surface-cache";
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
import { queueMediaUpload, takeMediaUpload } from "../doc-media-uploads";

/** Image and file blocks render authorized bytes as object URLs.
 * [COMP:app-web/image-embed]
 */
describe("[COMP:app-web/image-embed] Durable image/file embed render", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetSurfaceCache();mockAuthFetch.mockReset();
    vi.stubGlobal("URL", class extends URL {static createObjectURL=()=>"blob:fixture"; static revokeObjectURL=vi.fn();});
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();resetSurfaceCache();vi.unstubAllGlobals();
  });

  function mount(node: React.ReactNode) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    render(node);
  }

  function render(node: React.ReactNode) {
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

  it.each(["image", "file"] as const)("keeps %s upload state across a filled-to-empty transition", async (kind) => {
    const id = `lifetime-${kind}`;
    const dropped = new File(["fixture"], "shot.png", { type: "image/png" });
    const block = (ref: typeof wsRef | null) => kind === "image"
      ? <BlockImage block={{ kind, id, ref }} blockId={id} workspaceId="ws_1" />
      : <BlockFile block={{ kind, id, ref }} blockId={id} workspaceId="ws_1" />;
    mockAuthFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/upload")) throw new Error("upload failed on mount");
      return { ok: false, status: 403 };
    });
    queueMediaUpload(id, dropped);
    try {
      mount(block(wsRef));
      await act(async () => {});
      expect(mockAuthFetch).toHaveBeenCalledWith(expect.stringContaining("/upload"), {
        method: "POST", body: expect.any(FormData),
      });
      // Showing the picker later must not claim another file or lose the mount error.
      queueMediaUpload(id, dropped);
      render(block(null));
      expect(container.querySelector('[role="alert"]')?.textContent).toBe("upload failed on mount");
      expect(takeMediaUpload(id)).toBe(dropped);
    } finally {
      takeMediaUpload(id);
    }
  });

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
    expect(img?.getAttribute("src")).toBe("blob:fixture");
  });

  it("renders a download link at a local object URL for a file block", async () => {
    mockAuthFetch.mockResolvedValueOnce({
      ok: true,
      headers: new Headers({"X-Brian-Media-Valid-For-Ms":"30000"}),
      blob: async () => new Blob(["fixture"], {type:"application/pdf"}),
    });
    mount(
      <BlockFile
        block={{
          kind: "file",
          id: "f1",
          ref: { ...wsRef, path: "wf_2", mimeType: "application/pdf", name: "spec.pdf" },
        }}
        blockId="f1"
        workspaceId="ws_1"
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    const anchor = container.querySelector("a");
    expect(anchor).not.toBeNull();
    expect(anchor?.getAttribute("href")).toBe("blob:fixture");
    expect(anchor?.hasAttribute("download")).toBe(true);
    expect(container.textContent).toContain("spec.pdf");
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
    expect(img?.getAttribute("src")).toBe("blob:fixture");
  });
});

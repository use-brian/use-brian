// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Editor, EditorContent } from "@tiptap/react";
import { browserDocExtensions } from "../doc-schema";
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
import { queueMediaUpload } from "../doc-media-uploads";
import { BlockFile } from "../block-file";

/** Image and file blocks render authorized bytes as object URLs.
 * [COMP:app-web/image-embed]
 */
describe("[COMP:app-web/image-embed] Durable image/file embed render", () => {
  let container: HTMLDivElement;
  let root: Root;
  let imageEditor: Editor | undefined;

  beforeEach(() => {
    resetSurfaceCache();mockAuthFetch.mockReset();
    vi.stubGlobal("URL", class extends URL {static createObjectURL=(blob: Blob)=>`blob:fixture/${blob.type}`; static revokeObjectURL=vi.fn();});
  });

  afterEach(() => {
    act(() => {
      imageEditor?.destroy();
      imageEditor = undefined;
      root.unmount();
    });
    container.remove();
    resetSurfaceCache();
    vi.useRealTimers();
    vi.unstubAllGlobals();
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

  async function mountImageEditor(editable = true) {
    const block = { kind: "image", id: "photo", ref: wsRef, caption: "A caption" };
    const editor = new Editor({
      editable,
      extensions: browserDocExtensions({ workspaceId: "ws_1" }),
      content: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "before" }] },
          { type: "embed", attrs: { blockId: block.id, block: JSON.stringify(block) } },
          { type: "paragraph", content: [{ type: "text", text: "after" }] },
        ],
      },
    });
    imageEditor = editor;
    await act(async () => mount(<EditorContent editor={editor} />));
    return editor;
  }

  it.each([true, false])("moves the original image and caption on drop (preview available: %s)", async (available) => {
    mockAuthFetch.mockImplementation(async () => available ? mediaResponse("image/png") : new Response(null, { status: 404 }));
    const editor = await mountImageEditor();
    const preview = container.querySelector<HTMLElement>("figure [draggable=true]")!;
    expect(preview).not.toBeNull();
    if (available) expect(preview.querySelector("img")?.draggable).toBe(false);
    else {
      expect(preview.querySelector('[role="status"]')?.textContent).toBe(en.docPage.mediaBlock.previewUnavailable);
      expect(preview.querySelector("button")?.textContent).toBe(en.docPage.mediaBlock.retryPreview);
    }
    expect(container.querySelector("figcaption input")!.closest("[draggable=true]")).toBeNull();

    // jsdom has neither layout nor DataTransfer. Let the real node view
    // and ProseMirror handle dragstart and drop at the document end.
    const { view } = editor;
    const image = editor.state.doc.child(1);
    const start = editor.state.doc.child(0).nodeSize;
    const coords = vi.spyOn(view, "posAtCoords").mockReturnValue({ pos: start + 1, inside: start });
    const dataTransfer = { files: [], setDragImage: vi.fn(), clearData: vi.fn(), setData: vi.fn() };
    const drag = (type: string) =>
      Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true }), { dataTransfer });
    act(() => { preview.dispatchEvent(drag("dragstart")); });
    expect(view.dragging?.slice.content.firstChild?.eq(image)).toBe(true);
    coords.mockReturnValue({ pos: editor.state.doc.content.size, inside: -1 });
    act(() => { view.dom.dispatchEvent(drag("drop")); });
    expect(editor.state.doc.childCount).toBe(3);
    expect(editor.state.doc.child(1).textContent).toBe("after");
    expect(editor.state.doc.lastChild?.eq(image)).toBe(true);
    expect(mockAuthFetch.mock.calls.some(([url]) => url.includes("/upload"))).toBe(false);
  });

  it("keeps a read-only image and its caption out of the drag and edit controls", async () => {
    mockAuthFetch.mockResolvedValue(mediaResponse("image/png"));
    await mountImageEditor(false);
    expect(container.querySelector("figcaption")?.textContent).toBe("A caption");
    expect(container.querySelector("figure input, figure [draggable=true], figure [data-drag-handle]")).toBeNull();
  });

  describe("[COMP:app-web/media-uploads] Page uploads", () => {
    async function pick(file: File) {
      const input = container.querySelector("input")!;
      Object.defineProperty(input, "files", { configurable: true, value: [file] });
      await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    }

    it("rejects pasted recordings at the limit before POST and accepts a smaller replacement", async () => {
      const onChange = vi.fn();
      const audio = new File(["sample"], "meeting.mp3", { type: "audio/mpeg" });
      Object.defineProperty(audio, "size", { value: 20 * 1024 * 1024 });
      queueMediaUpload("f1", audio);
      mount(<BlockFile block={{ kind: "file", id: "f1", ref: null }} blockId="f1" workspaceId="ws_1" onChange={onChange} />);
      expect(mockAuthFetch).not.toHaveBeenCalled();
      expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/20 MB.*chat/);
      expect(onChange).not.toHaveBeenCalled();
      mockAuthFetch.mockResolvedValueOnce(Response.json({ files: [{ id: "wf_1" }] }));
      await pick(new File(["short"], "clip.mp3", { type: "audio/mpeg" }));
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(onChange).toHaveBeenCalledWith({ ref: {
        bucket: "workspace_files", path: "wf_1", name: "clip.mp3", sizeBytes: 5, mimeType: "audio/mpeg",
      } });
    });

    it("blocks oversized images from the picker and handles a server size rejection", async () => {
      mount(<BlockImage block={{ kind: "image", id: "i1", ref: null }} blockId="i1" workspaceId="ws_1" />);
      const image = new File(["sample"], "large.png", { type: "image/png" });
      Object.defineProperty(image, "size", { value: 26 * 1024 * 1024 });
      await pick(image);
      expect(mockAuthFetch).not.toHaveBeenCalled();
      const message = container.querySelector('[role="alert"]')?.textContent;
      expect(message).toContain("20 MB");
      mockAuthFetch.mockResolvedValueOnce(new Response("<html>Gateway</html>", { status: 413 }));
      await pick(new File(["small"], "small.png", { type: "image/png" }));
      expect(mockAuthFetch).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(message);
    });

    it.each([
      ["unsupported_type", en.docPage.mediaBlock.unsupportedFile],
      ["quota_exceeded", en.docPage.mediaBlock.storageFull],
      ["read_only", en.docPage.mediaBlock.uploadDenied],
    ])("explains %s using local copy", async (code, message) => {
      mount(<BlockFile block={{ kind: "file", id: "f1", ref: null }} blockId="f1" workspaceId="ws_1" />);
      mockAuthFetch.mockResolvedValueOnce(Response.json({ files: [{ code, error: "backend details" }] }));
      await pick(new File(["data"], "sample.bin"));
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(message);
    });

    it("never renders raw HTTP, per-file or network errors", async () => {
      const onChange = vi.fn();
      mount(<BlockFile block={{ kind: "file", id: "f1", ref: null }} blockId="f1" workspaceId="ws_1" onChange={onChange} />);
      mockAuthFetch
        .mockResolvedValueOnce(new Response("<html>Internal Server Error</html>", { status: 500 }))
        .mockResolvedValueOnce(Response.json({ files: [{ error: "backend details" }] }))
        .mockRejectedValueOnce(new TypeError("connection details"));
      for (let n = 0; n < 3; n++) {
        await pick(new File(["data"], "file.txt", { type: "text/plain" }));
        expect(container.querySelector('[role="alert"]')?.textContent).toBe(en.docPage.mediaBlock.uploadFailed);
        expect(container.querySelector("button")?.disabled).toBe(false);
      }
      expect(onChange).not.toHaveBeenCalled();
    });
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
    expect(img?.getAttribute("src")).toBe("blob:fixture/image/png");
  });

  function mediaResponse(mime: string) {
    return {
      ok: true,
      headers: new Headers({ "X-Brian-Media-Valid-For-Ms": "30000" }),
      blob: async () => new Blob(["fixture"], { type: mime }),
    };
  }

  describe("[COMP:app-web/block-image] Page image previews", () => {
    function images(count: number) {
      return Array.from({ length: count }, (_, i) => (
        <BlockImage key={i} blockId={`b${i}`} workspaceId="ws_1" readOnly
          block={{ kind: "image", id: `b${i}`, ref: { ...wsRef, path: `wf_${i}` } }} />
      ));
    }

    it("only reads nearby images on a long Page and stops renewing them after scrolling away", async () => {
      vi.useFakeTimers();
      const observed = new Map<Element, (near: boolean) => void>();
      vi.stubGlobal("IntersectionObserver", class {
        private target?: Element;
        constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
        observe(target: Element) {
          this.target = target;
          observed.set(target, isIntersecting => this.callback([{ isIntersecting }]));
        }
        disconnect() { if (this.target) observed.delete(this.target); }
      });
      mockAuthFetch.mockResolvedValue(mediaResponse("image/png"));
      mount(images(40));
      expect(mockAuthFetch).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain(en.docPage.mediaBlock.previewUnavailable);
      const near = [...observed.values()];
      expect(near).toHaveLength(40);
      await act(async () => { near.forEach((update, index) => update(index < 2)); });
      expect(mockAuthFetch).toHaveBeenCalledTimes(2);
      expect(container.querySelectorAll("img")).toHaveLength(2);

      const first = container.querySelector("img")!;
      const frame = first.parentElement!;
      Object.defineProperties(first, { naturalWidth: { value: 600 }, naturalHeight: { value: 1200 } });
      act(() => { first.dispatchEvent(new Event("load")); });
      await act(async () => {
        near[0]!(false);
        near[1]!(false);
        near[20]!(true);
        await vi.advanceTimersByTimeAsync(50);
        near[20]!(false);
        near[39]!(true);
        await vi.advanceTimersByTimeAsync(120);
      });
      expect(frame.style.aspectRatio).toBe("0.5 / 1");
      expect(mockAuthFetch).toHaveBeenCalledTimes(3);
      await act(async () => vi.advanceTimersByTimeAsync(30_001));
      expect(mockAuthFetch).toHaveBeenCalledTimes(4);
      expect(mockAuthFetch).toHaveBeenLastCalledWith(expect.stringContaining("/wf_39?"), { cache: "no-store" });
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:fixture/image/png");
      await act(async () => {
        near[0]!(true);
        await vi.advanceTimersByTimeAsync(120);
      });
      expect(mockAuthFetch).toHaveBeenLastCalledWith(expect.stringContaining("/wf_0?"), { cache: "no-store" });
      expect(container.querySelectorAll("img")).toHaveLength(2);
    });

    it("bounds transient retries and recovers when back online", async () => {
      vi.useFakeTimers();
      mockAuthFetch.mockResolvedValueOnce({ ok: false, status: 503 })
        .mockRejectedValueOnce(new TypeError("offline"))
        .mockResolvedValueOnce(mediaResponse("image/png"));
      mount(images(1));
      await act(async () => {});
      await act(async () => vi.advanceTimersByTimeAsync(2000));
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(mockAuthFetch).toHaveBeenCalledTimes(2);
      expect(container.querySelector("img")).toBeNull();
      await act(async () => { window.dispatchEvent(new Event("online")); });
      expect(container.querySelector("img")?.src).toBe("blob:fixture/image/png");
    });

    it("does not report a pending read as unavailable and only retries a denial on request", async () => {
      vi.useFakeTimers();
      mockAuthFetch.mockResolvedValueOnce({ ok: false, status: 403 }).mockResolvedValueOnce(mediaResponse("image/png"));
      mount(images(1));
      expect(container.textContent).not.toContain(en.docPage.mediaBlock.previewUnavailable);
      await act(async () => {});
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(mockAuthFetch).toHaveBeenCalledTimes(1);
      expect(container.querySelector("img")).toBeNull();
      expect(container.textContent).toContain(en.docPage.mediaBlock.previewUnavailable);
      const retry = container.querySelector("button");
      expect(retry?.textContent).toBe(en.docPage.mediaBlock.retryPreview);
      await act(async () => retry!.click());
      expect(container.querySelector("img")?.src).toBe("blob:fixture/image/png");
      expect(mockAuthFetch).toHaveBeenCalledTimes(2);
    });
  });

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

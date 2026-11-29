// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { PdfPageCanvas } from "../pdf/page-canvas";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.restoreAllMocks());

describe("responsive PDF source canvas", () => {
  it.each([0, 90] as const)("keeps the %s-degree bitmap proportional when its editor is narrower than its render width", async rotation => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as never);
    const cancel = vi.fn();
    const render = vi.fn(() => ({ promise: Promise.resolve(), cancel }));
    const document = { getPage: vi.fn(async () => ({
      getViewport: ({ scale, rotation }: { scale: number; rotation: number }) => ({ width: (rotation === 90 ? 800 : 600) * scale, height: (rotation === 90 ? 600 : 800) * scale }),
      render,
    })) } as unknown as PDFDocumentProxy;
    const host = window.document.createElement("div");
    window.document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<PdfPageCanvas document={document} sourcePageIndex={0} rotation={rotation} width={760} />));
      const canvas = host.querySelector("canvas")!;
      expect(canvas.style.width).toBe("760px");
      // PDF.js must leave widgets to the canonical HTML controls instead of
      // painting stale source values beneath changed form fields.
      expect(render).toHaveBeenCalledWith(expect.objectContaining({ annotationMode: 2 }));
      // A fixed pixel height plus max-width squeezes the source and misaligns
      // annotations. CSS must scale both dimensions from the bitmap ratio.
      expect(canvas.style.height).toBe("auto");
      expect(canvas.style.maxWidth).toBe("100%");
      expect(canvas.width / canvas.height).toBeCloseTo(rotation === 90 ? 4 / 3 : 3 / 4, 2);
      await act(async () => root.render(<PdfPageCanvas document={document} sourcePageIndex={0} rotation={rotation} width={380} />));
      expect(canvas.style.width).toBe("380px");
      expect(canvas.style.height).toBe("auto");
      expect(document.getPage).toHaveBeenCalledTimes(2);
    } finally { act(() => root.unmount()); host.remove(); }
    expect(cancel).toHaveBeenCalled();
  });
});

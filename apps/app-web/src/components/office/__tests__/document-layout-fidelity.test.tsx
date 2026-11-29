// @vitest-environment jsdom
/** Browser geometry follows canonical page/typography. [COMP:app-web/office-document-editor] */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, expect, vi } from "vitest";
import * as Y from "yjs";
import { getDocumentFragment, snapshotToYDoc, yDocToSnapshot } from "@use-brian/office-model";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import type { Dictionary } from "@/lib/i18n/dictionaries";
import { DocumentEditor } from "../document-editor";
import { documentFixture, uid } from "./editor-fixtures";

vi.mock("@/lib/use-doc-media", () => ({
  useOfficeResourceMedia: () => ({ url: "blob:fixture-header", error: null }),
}));

async function mount(snapshot = documentFixture(), role: "edit" | "view" | "comment" = "edit") {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const doc = snapshotToYDoc(snapshot);
  act(() => root.render(
    <I18nProvider locale="en" dict={en as unknown as Dictionary}>
      <DocumentEditor snapshot={snapshot} baseVersion={1} role={role} suggestMode={false}
        doc={role === "edit" ? doc : undefined} synced onCommand={vi.fn()} />
    </I18nProvider>,
  ));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  return {
    container, doc,
    close: () => { act(() => root.unmount()); doc.destroy(); container.remove(); },
  };
}

describe("[COMP:app-web/office-document-editor] native layout fidelity", () => {
  it("draws paper chrome outside canonical page dimensions", () => {
    const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../../app/globals.css"), "utf8");
    const rule = css.match(/\.office-document-section \{([^}]+)\}/)?.[1] ?? "";
    expect(rule).toMatch(/border:\s*0;/);
    expect(rule).toMatch(/outline:\s*1px solid/);
  });

  it.each([
    { distance: 18, margin: 72, space: 54 },
    { distance: 0, margin: 72, space: 72 },
    { distance: 72, margin: 72, space: 0 },
    { distance: 0, margin: 0, space: 0 },
  ])("projects header distance $distance in margin $margin without consuming body space", async ({ distance, margin, space }) => {
    const snapshot = documentFixture();
    snapshot.sections[0].page.headerDistancePt = distance;
    snapshot.sections[0].page.marginTopPt = margin;
    const view = await mount(snapshot);
    try {
      const section = view.container.querySelector<HTMLElement>(".office-document-section")!;
      expect(section.style.getPropertyValue("--office-header-top")).toBe(`${distance}pt`);
      expect(section.style.getPropertyValue("--office-header-bottom")).toBe("auto");
      expect(section.style.getPropertyValue("--office-header-space")).toBe(`${space}pt`);
      expect(section.style.getPropertyValue("--office-margin-top")).toBe(`${margin}pt`);
      expect(yDocToSnapshot(view.doc)).toEqual(snapshot);
    } finally { view.close(); }
  });

  it.each(["view", "comment"] as const)("uses the same geometry and typography in detached %s views", async role => {
    const snapshot = documentFixture();
    snapshot.sections[0].page.headerDistancePt = 18;
    snapshot.sections[0].header[0].style.fontSizePt = 9;
    const view = await mount(snapshot, role);
    try {
      const section = view.container.querySelector<HTMLElement>(".office-document-section")!;
      const header = view.container.querySelector<HTMLElement>(".office-document-header")!;
      expect(section.style.getPropertyValue("--office-header-top")).toBe("18pt");
      expect(header.style.fontSize).toBe("9pt");
      expect(header.style.lineHeight).toBe("1.15");
      expect(header.style.fontFamily).toContain("Arial");
      expect(yDocToSnapshot(view.doc)).toEqual(snapshot);
    } finally { view.close(); }
  });

  it("bounds header images by the band remaining after their explicit distance", async () => {
    const snapshot = documentFixture();
    snapshot.sections[0].page.marginTopPt = 36;
    snapshot.sections[0].page.headerDistancePt = 24;
    snapshot.sections[0].headerImage = {
      resourceId: snapshot.resources[0].id, altText: "Fictional logo", decorative: false, widthPt: 120, heightPt: 180,
    };
    const view = await mount(snapshot);
    try {
      const header = view.container.querySelector<HTMLElement>(".office-document-header")!;
      expect(header.style.getPropertyValue("--office-header-image-height")).toBe("12pt");
      expect(header.style.getPropertyValue("--office-header-image-width")).toBe("8pt");
      expect(yDocToSnapshot(view.doc)).toEqual(snapshot);
    } finally { view.close(); }
  });

  it("uses each block’s canonical font for its strut and single leading instead of application typography", async () => {
    const snapshot = documentFixture();
    const heading = snapshot.sections[0].nodes[0];
    if (heading.kind !== "heading") throw Error("heading required");
    heading.runs[0].style.fontSizePt = 22;
    snapshot.sections[0].header[0].style.fontSizePt = 9;
    snapshot.sections[0].footer[0].style.fontSizePt = 9;
    const view = await mount(snapshot);
    try {
      for (const [selector, size, family] of [
        ["h1", "22pt", "Arial"],
        [".office-document-header", "9pt", "Arial"],
        [".office-document-footer", "9pt", "Arial"],
        ["[data-office-table-cell-text]", "7.5pt", "Courier New"],
      ]) {
        const block = view.container.querySelector<HTMLElement>(selector)!;
        expect(block.style.fontSize).toBe(size);
        expect(block.style.lineHeight).toBe("1.15");
        expect(block.style.fontFamily).toContain(family);
      }
      expect(yDocToSnapshot(view.doc)).toEqual(snapshot);
    } finally { view.close(); }
  });

  it.each([
    { format: { lineSpacingPt: 10, lineSpacingRule: "exact" as const }, expected: "10pt" },
    { format: { lineSpacingPt: 10, lineSpacingRule: "atLeast" as const }, expected: "25.3pt" },
    { format: { lineSpacingMultiple: 1.5 }, expected: "1.5" },
  ])("retains explicit native line spacing $expected", async ({ format, expected }) => {
    const snapshot = documentFixture();
    const heading = snapshot.sections[0].nodes[0];
    if (heading.kind !== "heading") throw Error("heading required");
    Object.assign(heading, format);
    heading.runs[0].style.fontSizePt = 22;
    const view = await mount(snapshot);
    try {
      const block = view.container.querySelector<HTMLElement>("h1")!;
      expect(parseFloat(block.style.lineHeight)).toBeCloseTo(parseFloat(expected));
      if ("lineSpacingRule" in format && format.lineSpacingRule === "exact") {
        expect(block.style.getPropertyValue("--office-run-line-height")).toBe("0");
      }
      expect(yDocToSnapshot(view.doc)).toEqual(snapshot);
    } finally { view.close(); }
  });

  it.each(["body", "header", "footer"] as const)("refreshes the inherited %s font strut after collaborative inline changes", async blockKind => {
    const snapshot = documentFixture();
    const targetId = blockKind === "body" ? uid(12) : `${snapshot.sections[0].id}:${blockKind}`;
    const view = await mount(snapshot);
    try {
      let paragraph: Y.XmlElement | undefined;
      const find = (node: Y.XmlFragment | Y.XmlElement) => {
        for (const child of node.toArray()) {
          if (child instanceof Y.XmlElement) {
            if (child.getAttribute("id") === targetId) paragraph = child;
            find(child);
          }
        }
      };
      find(getDocumentFragment(view.doc));
      const text = paragraph?.get(0);
      if (!(text instanceof Y.XmlText)) throw Error("text required");
      const mark = text.toDelta()[0].attributes?.officeRun;
      await act(async () => {
        view.doc.transact(() => text.format(0, text.length, {
          officeRun: { ...mark, style: { ...mark.style, fontSizePt: 20, fontFamily: "Courier New" } },
        }), "remote");
      });
      const block = blockKind === "body"
        ? [...view.container.querySelectorAll<HTMLElement>("p")].find(node => node.textContent === "Body copy")!
        : view.container.querySelector<HTMLElement>(`.office-document-${blockKind}`)!;
      expect(block.style.fontSize).toBe("20pt");
      expect(block.style.lineHeight).toBe("1.15");
      expect(block.style.fontFamily).toContain("Courier New");
    } finally { view.close(); }
  });
});

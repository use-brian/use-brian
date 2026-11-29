// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { PresentationObject } from "@use-brian/office-model";
import { PresentationObjectVisual } from "../presentation-object-frame";
import { PresentationSlideVisual } from "../presentation-slide-visual";
import { presentationFixture, uid } from "./editor-fixtures";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import type { Dictionary } from "@/lib/i18n/dictionaries";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const slideSize = { widthPt: 960, heightPt: 540 };
type Table = Extract<PresentationObject, { kind: "table" }>;
function importedTable(): Table {
  const border = { color: "#94A3B8", widthPt: 1, style: "solid" as const };
  return {
    id: uid(100), kind: "table", locked: false, headerRows: 1,
    geometry: { xPt: 57.6, yPt: 115.2, widthPt: 720, heightPt: 158.4, rotationDeg: 0 },
    columnWidthsPt: [360, 360],
    rows: [["Metric", "Value"], ["Quantity", "2"], ["Rate", "400"], ["Total", "800"]].map((texts, r) => ({
      id: uid(110 + r), minHeightPt: 39.6,
      cells: texts.map((text, c) => ({
        id: uid(120 + r * 2 + c), rowSpan: 1, colSpan: 1, fill: "#F8FAFC",
        alignment: "start", verticalAlignment: "top",
        margins: { topPt: 8, rightPt: 8, bottomPt: 8, leftPt: 8 },
        borders: { top: border, right: border, bottom: border, left: border },
        runs: [{ id: uid(140 + r * 2 + c), text, style: { fontFamily: "Arial", fontSizePt: 16, color: "#111111", bold: false, italic: false, underline: false, strike: false } }],
      })),
    })),
  };
}
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
afterEach(() => { act(() => root?.unmount()); host?.remove(); });
function mount(object: Table, thumbnail = false, width = 360) {
  host = document.createElement("div");
  // Reproduce the portal's unscaled typography. Tests must not rely on a
  // browser's default font, nor on text presence (which passed when clipped).
  host.style.cssText = `font-size:16px;line-height:24px;container-type:inline-size;width:${width}px`;
  document.body.append(host);
  root = createRoot(host);
  const slide = { ...presentationFixture().slides[0], objects: [object] };
  act(() => root.render(<I18nProvider locale="en" dict={en as unknown as Dictionary}>{thumbnail
    ? <PresentationSlideVisual artifactId={uid(1)} slide={slide} slideSize={slideSize} />
    : <PresentationObjectVisual artifactId={uid(1)} object={object} slideSize={slideSize} />}</I18nProvider>));
  return host.querySelector("table")!;
}
// jsdom has no layout engine or container units. Resolve the emitted CSS
// lengths explicitly to verify the scaled row budget, not fake DOM rectangles.
function pixels(length: string, slideWidth: number): number {
  expect(length).toMatch(/^[-\d.]+(?:cqw|px)$/);
  return parseFloat(length) * (length.endsWith("cqw") ? slideWidth / 100 : 1);
}

describe("Presentation imported table projection", () => {
  it.each([240, 360, 960])("fits all four styled rows at a %ipx slide width without an inherited line-box strut", (width) => {
    const object = importedTable();
    const before = JSON.stringify(object);
    const table = mount(object, false, width);
    const scale = width / slideSize.widthPt;
    // Assert the strut fix first: an empty cell-level font size inherits the
    // unscaled portal font even when every inline span is correctly scaled.
    expect(pixels(table.rows[0].cells[0].style.fontSize, width)).toBeCloseTo(16 * scale);
    expect(table.style.tableLayout).toBe("fixed");
    expect(table.style.borderCollapse).toBe("collapse");
    expect([...table.querySelectorAll("col")].map(col => col.style.width)).toEqual(["50%", "50%"]);
    expect(table.style.width).toBe("100%");
    expect(table.style.height).toBe("100%");
    expect(table.style.boxSizing).toBe("border-box");
    expect(table.rows).toHaveLength(4);
    let bottom = 0;
    for (const [index, row] of [...table.rows].entries()) {
      expect(row.style.height).toBe("25%");
      const height = parseFloat(row.style.height) / 100 * object.geometry.heightPt * scale;
      expect(height).toBeCloseTo(39.6 * scale);
      for (const cell of row.cells) {
        const css = cell.style;
        expect(pixels(css.fontSize, width)).toBeCloseTo(16 * scale);
        expect(css.lineHeight).toBe("1.15");
        expect(css.overflow).toBe("hidden");
        expect(css.fontFamily).toContain("Arial");
        expect(css.color).toBe("rgb(17, 17, 17)");
        expect(css.backgroundColor).toBe("rgb(248, 250, 252)");
        expect(css.textAlign).toBe("start");
        expect(css.verticalAlign).toBe("top");
        expect(css.whiteSpace).toBe("pre-wrap");
        for (const side of ["Top", "Right", "Bottom", "Left"] as const) {
          expect(pixels(css[`padding${side}`], width)).toBeCloseTo(8 * scale);
          expect(css[`border${side}Style`]).toBe("solid");
          expect(css[`border${side}Color`]).toBe("rgb(148, 163, 184)");
          expect(pixels(css[`border${side}Width`], width)).toBeCloseTo(scale);
        }
        const lineBox = pixels(css.fontSize, width) * Number(css.lineHeight);
        const required = lineBox + pixels(css.paddingTop, width) + pixels(css.paddingBottom, width)
          + (pixels(css.borderTopWidth, width) + pixels(css.borderBottomWidth, width)) / 2;
        expect(required).toBeLessThan(height);
        expect(pixels(cell.querySelector("span")!.style.fontSize, width)).toBeCloseTo(16 * scale);
      }
      bottom += height;
      expect(bottom).toBeCloseTo((index + 1) * 39.6 * scale);
    }
    expect(bottom).toBeCloseTo(object.geometry.heightPt * scale);
    expect(JSON.stringify(object)).toBe(before);
  });

  it("projects the same dimensions in point-space thumbnails / Present mode", () => {
    const table = mount(importedTable(), true);
    const frame = host.querySelector("foreignObject")!;
    expect(["x", "y", "width", "height"].map(key => frame.getAttribute(key))).toEqual(["57.6", "115.2", "720", "158.4"]);
    expect([...table.querySelectorAll("col")].map(col => col.style.width)).toEqual(["50%", "50%"]);
    expect([...table.rows].map(row => row.style.height)).toEqual(Array(4).fill("25%"));
    expect(table.style.boxSizing).toBe("border-box");
    for (const cell of table.querySelectorAll("td")) {
      expect(cell.style.fontSize).toBe("16px");
      expect(cell.style.lineHeight).toBe("1.15");
      expect(cell.style.fontFamily).toContain("Arial");
      expect(cell.style.overflow).toBe("hidden");
      for (const side of ["Top", "Right", "Bottom", "Left"] as const) {
        expect(cell.style[`padding${side}`]).toBe("8px");
        expect(cell.style[`border${side}Width`]).toBe("1px");
        expect(cell.style[`border${side}Style`]).toBe("solid");
        expect(cell.style[`border${side}Color`]).toBe("rgb(148, 163, 184)");
      }
    }
  });

  it.each([false, true])("uses resolved column totals and object-relative row ratios (points: %s)", (points) => {
    const object = importedTable();
    // Declared widths need not total the frame width; normalize the resolved
    // total, while keeping row heights relative to geometry, not their sum.
    object.columnWidthsPt = [100, 300];
    object.rows[0].minHeightPt = 19.8;
    object.rows[1].minHeightPt = 59.4;
    object.rows[2].minHeightPt = undefined;
    const table = mount(object, points);
    expect([...table.querySelectorAll("col")].map(col => col.style.width)).toEqual(["25%", "75%"]);
    expect([...table.rows].map(row => row.style.height)).toEqual(["12.5%", "37.5%", "", "25%"]);
  });

  it("preserves individual border styles, table defaults, cell overrides and spans", () => {
    const object = importedTable();
    object.columnWidthsPt = [240, 480];
    object.margins = { topPt: 2, rightPt: 3, bottomPt: 4, leftPt: 5 };
    object.borders = { right: { color: "#123456", widthPt: 2, style: "dashed" } };
    const cell = object.rows[0].cells[0];
    cell.margins = undefined;
    cell.borders = {
      top: { color: "#112233", widthPt: 3, style: "dotted" },
      bottom: { color: "#445566", widthPt: 4, style: "double" },
      left: { color: "#778899", widthPt: 0, style: "none" },
    };
    cell.alignment = "end";
    cell.verticalAlignment = "bottom";
    cell.wrapText = false;
    cell.colSpan = 2;
    cell.rowSpan = 2;
    object.rows[0].cells.pop();
    object.rows[1].cells = [];
    const table = mount(object, true);
    const projected = table.rows[0].cells[0];
    expect(projected.colSpan).toBe(2);
    expect(projected.rowSpan).toBe(2);
    const columnPercentages = [...table.querySelectorAll("col")].map(col => parseFloat(col.style.width));
    expect(columnPercentages[0]).toBeCloseTo(100 / 3);
    expect(columnPercentages[1]).toBeCloseTo(200 / 3);
    const css = projected.style;
    expect([css.borderTopStyle, css.borderRightStyle, css.borderBottomStyle, css.borderLeftStyle]).toEqual(["dotted", "dashed", "double", "none"]);
    expect([css.borderTopWidth, css.borderRightWidth, css.borderBottomWidth]).toEqual(["3px", "2px", "4px"]);
    expect(css.borderRightColor).toBe("rgb(18, 52, 86)");
    expect([css.paddingTop, css.paddingRight, css.paddingBottom, css.paddingLeft]).toEqual(["2px", "3px", "4px", "5px"]);
    expect(css.textAlign).toBe("end");
    expect(css.verticalAlign).toBe("bottom");
    expect(css.whiteSpace).toBe("pre");
    // The next row's own explicit margins remain authoritative.
    expect(table.rows[2].cells[0].style.paddingTop).toBe("8px");
  });
});

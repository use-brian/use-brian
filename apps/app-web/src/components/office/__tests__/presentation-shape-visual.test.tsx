/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { PresentationObject } from "@use-brian/office-model";
import { PresentationObjectVisual } from "../presentation-object-frame";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import type { Dictionary } from "@/lib/i18n/dictionaries";

const shape: Extract<PresentationObject, { kind: "shape" }> = {
  id: "00000000-0000-4000-8000-000000000101", kind: "shape", locked: false,
  shape: "roundedRectangle", fill: "#EAF2FF", strokeWidthPt: 1, text: [],
  geometry: { xPt: 0, yPt: 0, widthPt: 240, heightPt: 120, rotationDeg: 0 },
};
describe("[COMP:app-web/office-presentation-editor] native shape projection", () => {
  it.each(["points", "responsive"] as const)("uses a circular shortest-side roundRect radius at %s scale", (renderScale) => {
    const html = renderToStaticMarkup(<I18nProvider locale="en" dict={en as unknown as Dictionary}><PresentationObjectVisual artifactId={shape.id} object={shape} slideSize={{ widthPt: 1000, heightPt: 600 }} renderScale={renderScale} /></I18nProvider>);
    const visual = new DOMParser().parseFromString(html, "text/html").querySelector<HTMLElement>('[data-presentation-object-visual="shape"]')!;
    expect(visual.style.borderRadius).toBe(renderScale === "points" ? "20px" : "2cqw");
  });
});

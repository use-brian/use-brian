// @vitest-environment jsdom
/**
 * [COMP:app-web/block-action-menu] Block menu — capability gating.
 *
 * The SAME menu serves the full doc surface and the skill body editor's
 * md-restricted schema, so what it offers must derive from the mounted
 * editor's capabilities, not the host: Turn-into lists only
 * schema-representable kinds, Color needs the `color`/`bgColor` DocAttrs,
 * Copy-link needs the workspace+page context. Both hosts are exercised with
 * REAL editors (the pure gates are covered in block-actions.test.ts; this
 * pins the rendered rows).
 */

import { describe, expect, it, afterEach, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Editor, type AnyExtension } from "@tiptap/core";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import type { Dictionary } from "@/lib/i18n/dictionaries/en";
import { skillBodySchemaExtensions } from "@/lib/skill-markdown";
import { browserDocExtensions } from "../doc-schema";
import { BlockActionMenu } from "../block-action-menu";

const mocks = vi.hoisted(() => ({ bestInternalShareLink: vi.fn() }));
vi.mock("@/lib/api/internal-links", () => ({
  bestInternalShareLink: mocks.bestInternalShareLink,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dict = en as unknown as Dictionary;
const ba = en.docPage.blockActions;
const slashItems = en.docPage.slashMenu.items;

let root: Root | null = null;
let host: HTMLElement | null = null;
let editor: Editor | null = null;
let editorEl: HTMLElement | null = null;
let anchor: HTMLElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  editor?.destroy();
  editor = null;
  editorEl?.remove();
  editorEl = null;
  host?.remove();
  host = null;
  anchor?.remove();
  anchor = null;
  mocks.bestInternalShareLink.mockReset();
  vi.restoreAllMocks();
});

function mountMenu(opts: { extensions: AnyExtension[]; pageContext?: boolean; task?: boolean }) {
  const paragraph = { type: "paragraph", content: [{ type: "text", text: "hi" }] };
  const block = opts.task
    ? { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [paragraph] }] }
    : paragraph;
  const pos = opts.task ? 1 : 0;
  editorEl = document.createElement("div");
  document.body.appendChild(editorEl);
  editor = new Editor({
    element: editorEl,
    extensions: opts.extensions,
    content: { type: "doc", content: [block] },
  });
  anchor = document.createElement("div");
  document.body.appendChild(anchor);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <I18nProvider locale="en" dict={dict}>
        <BlockActionMenu
          editor={editor!}
          getTarget={() => ({ node: editor!.state.doc.nodeAt(pos)!, pos })}
          anchorEl={anchor}
          onClose={() => {}}
          {...(opts.pageContext ? { workspaceId: "w1", pageId: "p1" } : {})}
        />
      </I18nProvider>,
    );
  });
}

/** The portalled menu root (the component portals to document.body). */
function menuEl(): HTMLElement {
  const el = document.querySelector<HTMLElement>('[data-popover="block-actions"]');
  expect(el).not.toBeNull();
  return el!;
}

function rowLabels(): string[] {
  return Array.from(
    menuEl().querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ).map((b) => b.textContent ?? "");
}

/** The portalled hover panel (Turn into / Color). Not inside the menu scroller. */
function flyoutEl(): HTMLElement {
  const el = document.querySelector<HTMLElement>('[data-submenu="flyout"]');
  expect(el).not.toBeNull();
  return el!;
}

function radioLabels(root: ParentNode = menuEl()): string[] {
  return Array.from(root.querySelectorAll('[role="menuitemradio"]')).map(
    (b) => b.textContent ?? "",
  );
}

/** Open a hover submenu (React derives mouseenter from a bubbling mouseover). */
function openSubmenu(label: string) {
  const row = Array.from(
    menuEl().querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ).find((b) => (b.textContent ?? "").includes(label));
  expect(row).not.toBeUndefined();
  act(() => {
    row!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  });
}

describe("[COMP:app-web/block-action-menu] capability gating", () => {
  it("doc host: full menu — Turn-into catalogue, Color, Copy link", () => {
    mountMenu({ extensions: browserDocExtensions(), pageContext: true });
    const labels = rowLabels();
    expect(labels.some((l) => l.includes(ba.turnInto))).toBe(true);
    expect(labels.some((l) => l.includes(ba.color))).toBe(true);
    expect(labels.some((l) => l.includes(ba.copyLink))).toBe(true);
    expect(labels.some((l) => l.includes(ba.duplicate))).toBe(true);
    expect(labels.some((l) => l.includes(ba.delete))).toBe(true);

    openSubmenu(ba.turnInto);
    const kinds = radioLabels(flyoutEl());
    expect(kinds).toHaveLength(12);
    expect(kinds.some((l) => l.includes(slashItems.heading_4))).toBe(true);
    expect(kinds.some((l) => l.includes(slashItems.to_do))).toBe(true);
  });

  it("skill host (md schema, no page context): Turn-into filtered, no Color, no Copy link", () => {
    mountMenu({ extensions: [...skillBodySchemaExtensions] });
    const labels = rowLabels();
    expect(labels.some((l) => l.includes(ba.turnInto))).toBe(true);
    expect(labels.some((l) => l.includes(ba.color))).toBe(false);
    expect(labels.some((l) => l.includes(ba.copyLink))).toBe(false);
    // Comment never shows without an onComment handler.
    expect(labels.some((l) => l.includes(ba.comment))).toBe(false);
    expect(labels.some((l) => l.includes(ba.duplicate))).toBe(true);
    expect(labels.some((l) => l.includes(ba.delete))).toBe(true);

    openSubmenu(ba.turnInto);
    const kinds = radioLabels(flyoutEl());
    // paragraph, h1-3, bulleted, numbered, quote, code — the md set.
    expect(kinds).toHaveLength(8);
    expect(kinds.some((l) => l.includes(slashItems.heading_4))).toBe(false);
    expect(kinds.some((l) => l.includes(slashItems.to_do))).toBe(false);
    expect(kinds.some((l) => l.includes(slashItems.callout))).toBe(false);
    expect(kinds.some((l) => l.includes(slashItems.toggle))).toBe(false);
  });

  it("updates a to-do and its swatches without reopening the menu", () => {
    mountMenu({ extensions: browserDocExtensions(), task: true });
    openSubmenu(ba.color);
    const row = editorEl!.querySelector("li")!;
    const swatch = (label: string, grid: "text" | "background") => {
      const buttons = flyoutEl().querySelectorAll<HTMLButtonElement>(
        `[role="menuitemradio"][aria-label="${label}"]`,
      );
      return buttons[grid === "text" ? 0 : 1];
    };

    act(() => swatch(ba.colorYellow, "background").click());
    expect(row.dataset.bg).toBe("yellow");
    expect(swatch(ba.colorYellow, "background").getAttribute("aria-checked")).toBe("true");
    expect(flyoutEl().textContent).toContain(ba.colorClear);

    act(() => swatch(ba.colorDefault, "background").click());
    expect(row.hasAttribute("data-bg")).toBe(false);
    expect(swatch(ba.colorDefault, "background").getAttribute("aria-checked")).toBe("true");
    expect(flyoutEl().textContent).not.toContain(ba.colorClear);

    act(() => swatch(ba.colorBlue, "text").click());
    act(() => swatch(ba.colorGreen, "background").click());
    expect(row.dataset.color).toBe("blue");
    expect(row.dataset.bg).toBe("green");
    const reset = Array.from(flyoutEl().querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find((button) => button.textContent === ba.colorClear);
    act(() => reset!.click());
    expect(row.hasAttribute("data-bg")).toBe(false);
    expect(row.hasAttribute("data-color")).toBe(false);
    expect(flyoutEl().textContent).not.toContain(ba.colorClear);
    expect(row.querySelector("input")!.checked).toBe(true);
  });

  it("copies the capability-selected block link", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    mocks.bestInternalShareLink.mockResolvedValue({
      url: "https://brain.example/s/product/roadmap#b-block-1",
      capabilities: { internalLinkAliasesVersion: 1 },
    });
    mountMenu({ extensions: browserDocExtensions(), pageContext: true });
    const copy = Array.from(menuEl().querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find((button) => button.textContent?.includes(ba.copyLink));
    expect(copy).not.toBeUndefined();

    await act(async () => { copy!.click(); });

    expect(mocks.bestInternalShareLink).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: "w1",
      pageId: "p1",
      blockId: expect.any(String),
    }));
    expect(writeText).toHaveBeenCalledWith("https://brain.example/s/product/roadmap#b-block-1");
  });
});

/**
 * Touch mode (responsive contract M2 / M5). A hover fly-out beside a 240px
 * menu has nowhere to go on a 390px phone, and a finger never hovers — so on
 * a coarse pointer a submenu row toggles on TAP and its list renders as a
 * second level INSIDE the menu. Pointer class comes from `matchMedia`, which
 * jsdom lacks, so the test installs one.
 */
describe("[COMP:app-web/block-action-menu] touch mode", () => {
  const originalMatchMedia = (window as { matchMedia?: unknown }).matchMedia;
  afterEach(() => {
    (window as { matchMedia?: unknown }).matchMedia = originalMatchMedia;
  });

  function installCoarseMatchMedia() {
    (window as { matchMedia?: unknown }).matchMedia = (query: string) => ({
      matches: query.includes("hover: none"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    });
  }

  it("opens Turn into inline on tap and never as a fly-out", () => {
    installCoarseMatchMedia();
    mountMenu({ extensions: browserDocExtensions(), pageContext: true });
    expect(menuEl().getAttribute("data-coarse")).toBe("true");
    // Every row is a 44px target on touch (M3).
    expect(menuEl().className).toContain("[&_[role=menuitem]]:min-h-11");

    const row = Array.from(
      menuEl().querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((b) => (b.textContent ?? "").includes(ba.turnInto));
    expect(row).not.toBeUndefined();
    // A hover-derived mouseover must NOT open it on touch (a tap fires one
    // first, which would pre-empt the toggle).
    act(() => {
      row!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(menuEl().querySelector('[data-submenu]')).toBeNull();

    act(() => {
      row!.click();
    });
    const sub = menuEl().querySelector<HTMLElement>('[data-submenu]');
    expect(sub).not.toBeNull();
    expect(sub!.getAttribute("data-submenu")).toBe("inline");
    expect(sub!.className).not.toContain("left-full");
    expect(row!.getAttribute("aria-expanded")).toBe("true");
    expect(sub!.querySelectorAll('[role="menuitemradio"]').length).toBeGreaterThan(0);

    // Second tap folds it back.
    act(() => {
      row!.click();
    });
    expect(menuEl().querySelector('[data-submenu]')).toBeNull();
  });

  it("keeps the hover panel beside the menu, outside its scroll box", () => {
    mountMenu({ extensions: browserDocExtensions(), pageContext: true });
    expect(menuEl().getAttribute("data-coarse")).toBeNull();
    openSubmenu(ba.turnInto);
    const sub = flyoutEl();
    expect(menuEl().contains(sub)).toBe(false);
    expect(sub.getAttribute("data-popover")).toBe("block-actions-flyout");
    expect(sub.className).not.toContain("left-full");
    expect(sub.className).toContain("overflow-y-auto");
    expect(radioLabels(sub).length).toBeGreaterThan(0);
  });
});

describe("[COMP:app-web/block-action-menu] flyout geometry", () => {
  it("tracks the scroll box edge and row position through scrolling and resizing", () => {
    let rowTop = 80;
    let menuLeft = 40;
    const rect = (left: number, top: number, width: number, height: number) =>
      ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON() {} });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.popover === "block-actions") return rect(menuLeft, 40, 240, 200);
      if (this.dataset.submenu === "flyout") return rect(0, 0, 208, 160);
      if (this.getAttribute("aria-haspopup") === "menu") return rect(menuLeft + 1, rowTop, 238, 32);
      return rect(40, 16, 24, 24);
    });
    mountMenu({ extensions: browserDocExtensions(), pageContext: true });
    openSubmenu(ba.turnInto);
    expect(flyoutEl().style.left).toBe("284px");
    expect(flyoutEl().style.top).toBe("80px");

    rowTop = 52;
    act(() => { menuEl().dispatchEvent(new Event("scroll")); });
    expect(flyoutEl().style.top).toBe("52px");
    // Scrolling the child leaves the parent's scroll position alone.
    act(() => { flyoutEl().dispatchEvent(new Event("scroll")); });
    expect(menuEl().scrollTop).toBe(0);

    menuLeft = 800;
    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(flyoutEl().style.left).toBe("588px");
    expect(flyoutEl().dataset.flyoutSide).toBe("left");

    rowTop = 0;
    act(() => { menuEl().dispatchEvent(new Event("scroll")); });
    expect(flyoutEl().style.visibility).toBe("hidden");
  });
});

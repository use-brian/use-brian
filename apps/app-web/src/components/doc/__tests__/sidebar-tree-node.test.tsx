/**
 * [COMP:app-web/sidebar-tree-node] Nested sub-page tree row.
 *
 * vitest in app-web is node-only (no jsdom) — we mount through
 * `renderToString` (wrapped in a `<DndContext>` the row's draggable/droppable
 * hooks need) and assert against the static markup. The contract under test:
 * a draft row inside a **saved** (Favorites) subtree is *kept by ancestry*, so
 * it must NOT show the "Save page" CTA / prune countdown — while a draft with
 * no saved ancestor still does. This is the exact UX the screenshot bug
 * reported: a child under a saved parent should not need its own Save.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import { DndContext } from "@dnd-kit/core";

import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import type { Dictionary } from "@/lib/i18n/dictionaries";
import { SidebarTreeNode } from "../sidebar-tree-node";
import type { TreeNode } from "@/lib/sidebar-tree";
import type { ViewListRow } from "@/lib/api/views";

const dict = en as unknown as Dictionary;
const noop = () => {};
const drop = vi.hoisted(() => ({ overId: null as string | null }));

vi.mock("@dnd-kit/core", async (importOriginal) => {
  const original = await importOriginal<typeof import("@dnd-kit/core")>();
  return {
    ...original,
    useDroppable: (args: Parameters<typeof original.useDroppable>[0]) => ({
      ...original.useDroppable(args),
      over: drop.overId ? { id: drop.overId } : null,
      isOver: drop.overId === args.id,
    }),
  };
});

afterEach(() => { drop.overId = null; });

// 28 days out (+1h cushion so Math.round in daysUntilPrune lands on 28).
const in28Days = new Date(Date.now() + 28 * 86_400_000 + 3_600_000).toISOString();

function draftNode(id: string): TreeNode {
  return {
    row: {
      id,
      name: id,
      icon: null,
      state: "draft",
      entity: null,
      viewType: null,
      nameOrigin: "placeholder",
      nestParentId: "saved-parent",
      position: 0,
    } as unknown as ViewListRow,
    children: [],
    depth: 1,
  };
}

function render(
  node: TreeNode,
  keptByAncestry: Set<string>,
  indentOffset = 0,
  next?: TreeNode,
): string {
  return renderToString(
    <I18nProvider locale="en" dict={dict}>
      <DndContext>
        <ul>
          {(next ? [node, next] : [node]).map((item, index) => (
            <SidebarTreeNode
              key={item.row.id}
              node={item}
              activeId={node.row.id}
              expanded={{ [node.row.id]: node.children.length > 0 }}
              onToggleExpand={noop}
              onSelect={noop}
              onAddChild={noop}
              onRename={noop}
              onDuplicate={noop}
              onSave={noop}
              onUnsave={noop}
              onDelete={noop}
              onMoveToRoot={noop}
              draftPruneByid={{ [node.row.id]: in28Days }}
              keptByAncestry={keptByAncestry}
              draggingId={null}
              onPlaceSibling={noop}
              moveDisabled={false}
              dropDisabled={false}
              indentOffset={indentOffset}
              previous={index === 1 ? node.row : undefined}
              next={index === 0 ? next?.row : undefined}
            />
          ))}
        </ul>
      </DndContext>
    </I18nProvider>,
  );
}

describe("[COMP:app-web/sidebar-tree-node] kept-by-ancestry suppression", () => {
  it("shows the Save CTA on a draft with no saved ancestor", () => {
    const node = draftNode("child");
    const html = render(node, new Set());
    expect(html).toContain("28d until auto-delete");
    expect(html).toContain(en.docPage.sidebarDraftSave); // "Save page"
  });

  it("suppresses the Save CTA + countdown when filed under a saved parent", () => {
    const node = draftNode("child");
    const html = render(node, new Set(["child"]));
    expect(html).not.toContain("until auto-delete");
    expect(html).not.toContain(en.docPage.sidebarDraftSave);
  });
});

describe("[COMP:app-web/sidebar-tree-node] Temporary-page icon ghost", () => {
  it("ghosts the icon on an auto-pruning draft", () => {
    const node = draftNode("child");
    const html = render(node, new Set());
    expect(html).toContain("doc-icon-temporary");
  });

  it("does not ghost a draft kept by a saved ancestor", () => {
    // Kept by ancestry → spared by the prune worker, so it is not temporary.
    const node = draftNode("child");
    const html = render(node, new Set(["child"]));
    expect(html).not.toContain("doc-icon-temporary");
  });
});

describe("[COMP:app-web/sidebar-tree-node] teamspace content indent", () => {
  it("adds the offset to the row content without changing depth", () => {
    const node = draftNode("child");
    expect(render(node, new Set(["child"]))).toContain("padding-left:16px");
    // depth 1 (12) + slot (4) + one teamspace step (12).
    expect(render(node, new Set(["child"]), 12)).toContain("padding-left:28px");
  });
});

describe("[COMP:app-web/sidebar-tree-node] sibling insertion line", () => {
  it("shows one line below the preceding subtree from either edge of the gap", () => {
    const first = { ...draftNode("First"), children: [draftNode("Expanded child")] };
    const second = draftNode("Second");
    drop.overId = "First::after";
    const fromFirst = render(first, new Set(), 0, second);
    drop.overId = "Second::before";
    const fromSecond = render(first, new Set(), 0, second);

    expect(fromFirst).toBe(fromSecond);
    expect(fromFirst.match(/data-sidebar-page-insertion/g)).toHaveLength(1);
    expect(fromFirst).toMatch(/Expanded child.*data-sidebar-page-insertion="before".*Second/);
  });

  it("draws the terminal line at the bottom of the last subtree", () => {
    const last = { ...draftNode("Last"), children: [draftNode("Expanded child")] };
    drop.overId = "Last::after";
    expect(render(last, new Set())).toMatch(/data-sidebar-page-insertion="after"[^>]*bottom-0/);
  });
});

describe("[COMP:app-web/sidebar-tree-node] nesting drop target", () => {
  it("highlights only the row under a center drop, including the selected row", () => {
    const first = draftNode("First");
    const second = draftNode("Second");
    drop.overId = "First::onto";
    expect(render(first, new Set(), 0, second)).toMatch(/doc-nav-active doc-nav-drop-target/);

    drop.overId = "Second::onto";
    const nested = render(first, new Set(), 0, second);
    expect(nested.match(/doc-nav-drop-target/g)).toHaveLength(1);
    expect(nested).toMatch(/doc-nav-drop-target[^>]*>.*title="Second"/);
    expect(nested).not.toContain("data-sidebar-page-insertion");

    drop.overId = "Second::before";
    const reordered = render(first, new Set(), 0, second);
    expect(reordered).toContain('data-sidebar-page-insertion="before"');
    expect(reordered).not.toContain("doc-nav-drop-target");
  });
});

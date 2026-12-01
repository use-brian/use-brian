// @vitest-environment jsdom
/** [COMP:app-web/ai-generating-decoration] Inline progress placement and streaming updates. */

import { describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { docExtensions, docSchema } from "@use-brian/doc-model";
import { publishBuildActivity } from "@/lib/build-activity";
import { aiGeneratingKey, anchorWidgetPos, createAiGeneratingExtension } from "../ai-generating-decoration";

const schema = docSchema();

function doc() {
  return schema.node("doc", null, [
    schema.node("paragraph", { blockId: "blk-a" }, [schema.text("first")]),
    schema.node("paragraph", { blockId: "blk-b" }, [schema.text("second")]),
  ]);
}

describe("[COMP:app-web/ai-generating-decoration] anchorWidgetPos", () => {
  it("returns null for a null anchor (indicator off)", () => {
    expect(anchorWidgetPos(doc(), null)).toBeNull();
  });

  it("returns null when the anchor block is gone (mid-churn / cleared)", () => {
    expect(anchorWidgetPos(doc(), "does-not-exist")).toBeNull();
  });

  it("places the widget just after the matching block", () => {
    const d = doc();
    // First paragraph spans positions 0..7 ("first" = 5 chars + 2 boundary
    // tokens), so the position right after it is its end offset.
    const firstEnd = d.child(0).nodeSize;
    expect(anchorWidgetPos(d, "blk-a")).toBe(firstEnd);
  });

  it("anchors to the correct block when several are present", () => {
    const d = doc();
    const expected = d.child(0).nodeSize + d.child(1).nodeSize;
    expect(anchorWidgetPos(d, "blk-b")).toBe(expected);
  });
});

it("updates a streaming line without re-inserting rows in the live region", () => {
  const editor = new Editor({
    extensions: [...docExtensions(), createAiGeneratingExtension({ generating: "Generating…", thinking: "Thinking" })],
    content: doc().toJSON(),
  });
  const idle = { isStreaming: false, tools: [], text: "", reasoning: "", events: [], error: null };
  const observer = new MutationObserver(() => {});
  try {
    publishBuildActivity(idle);
    editor.view.dispatch(editor.state.tr.setMeta(aiGeneratingKey, { blockId: "blk-a" }));
    const status = editor.view.dom.querySelector<HTMLElement>('[role="status"]')!;
    const first = { id: "1", kind: "step" as const, text: "Reading page" };
    const second = { id: "2", kind: "reasoning" as const, text: "Checking" };
    publishBuildActivity({ ...idle, isStreaming: true, events: [first, second] });
    observer.observe(status.firstElementChild!, { childList: true });
    publishBuildActivity({ ...idle, isStreaming: true, events: [first, { ...second, text: "Checking totals" }] });

    expect(status.querySelector(".is-newest")?.textContent).toBe("Thinking: Checking totals");
    expect(observer.takeRecords()).toHaveLength(0);
    publishBuildActivity(idle);
    expect(status.textContent).toBe("");
    expect(editor.view.dom.contains(status)).toBe(true);
  } finally {
    observer.disconnect();
    editor.destroy();
    publishBuildActivity(idle);
  }
});

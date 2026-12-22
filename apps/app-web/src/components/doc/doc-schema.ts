"use client";

/**
 * The browser editor's Tiptap extension list. Built from the SHARED schema in
 * `@use-brian/doc-model` (so the editor and the Yjs server agree byte-for-byte)
 * with React node-views layered onto the custom nodes via `.extend()` — which
 * adds rendering only, leaving the schema identical so collaboration stays in
 * sync.
 *
 * The `personMention` / `pageMention` nodes are intentionally **dropped** here:
 * the editor re-adds them via the behaviour-bearing mention extensions
 * (`createPersonMentionExtension` / `createPageMentionExtension`, which
 * `.extend()` the same shared nodes with the `@` Suggestion plugin). Leaving
 * the bare nodes in this list too would register `personMention` twice and
 * Tiptap throws on the duplicate. The node *spec* is identical either way, so
 * the derived schema the Yjs server builds stays byte-for-byte matched.
 *
 * [COMP:app-web/doc-schema]
 */

import { docExtensions, projectDrawingNodeJSON } from "@use-brian/doc-model";
import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { Fragment, Slice } from '@tiptap/pm/model';
import { ySyncPluginKey } from 'y-prosemirror';
import { ReactNodeViewRenderer } from "@tiptap/react";
import type { AnyExtension } from "@tiptap/core";
import { NodeRange } from "@tiptap/extension-node-range";
import { EmbedView } from "./node-views/embed-view";
import { CalloutView } from "./node-views/callout-view";
import { ToggleView } from "./node-views/toggle-view";
import { TableView } from "./node-views/table-view";
import { BlockIndent } from "./block-indent";
import { ListNormalizer } from "./list-normalizer";
import { BlockAreaSelect } from "./block-area-select";
import { BlockSelectionClipboard } from "./block-selection-clipboard";
import { DocMediaPaste } from "./doc-media-paste";
import { DocPlainPaste } from "./doc-plain-paste";
import { SmartArrows } from "./smart-arrows";
import { timecodeDecoration } from "./timecode-decoration";

/** Node names the editor owns via the mention extensions, not the base list. */
const MENTION_NODE_NAMES = new Set(["personMention", "pageMention"]);

/**
 * @param opts.workspaceId scopes paste/drag-drop media uploads to the durable
 *   `/api/doc-files` endpoint. Omitted by the node-only unit-test editors —
 *   the paste extension then no-ops, leaving normal text/HTML paste untouched.
 */
export function browserDocExtensions(opts?: {
  workspaceId?: string;
  /**
   * Turns the model's literal `[H:MM:SS]` citation prose into seek links on a
   * recording brief. Omitted → citations stay plain text, which is correct for
   * every page that has no recording.
   */
  timecodes?: { onSeek?: (ms: number) => void; hrefBase?: string };
}): AnyExtension[] {
  const mapped = docExtensions()
    .filter((ext) => !MENTION_NODE_NAMES.has(ext.name))
    .map((ext) => {
      switch (ext.name) {
        case "embed":
          // The embed wraps a fully-interactive A2UI widget (inline cell
          // editors, filter/sort/group, add-row, board card DnD). Two
          // editor-behaviour overrides let that widget own its pointer events:
          //   - `stopEvent: () => true` — ProseMirror ignores every event
          //     inside the node-view, so a click lands on the cell editor
          //     instead of being captured as an atom NodeSelection (the
          //     "select the whole block" teal ring that made it un-editable).
          //   - `draggable: false` — no native HTML5 block-drag stealing
          //     mousedowns from the widget's own row controls.
          // Neither touches the synced node spec (type/attrs/content), so the
          // Yjs server's derived schema stays byte-for-byte identical.
          return ext.extend({
            draggable: false,
            addNodeView: () =>
              ReactNodeViewRenderer(EmbedView, { stopEvent: () => true }),
          });
        case "taskItem":
          // Tiptap applies DocAttrs on mount, but its update only syncs the
          // checkbox. Keep the same row (and pinned grip) across color edits.
          return ext.extend({
            addNodeView() {
              const render = this.parent!();
              return (props) => {
                const view = render(props);
                return {
                  ...view,
                  update(node, decorations, innerDecorations) {
                    if (!view.update?.(node, decorations, innerDecorations)) return false;
                    const { dataset } = view.dom;
                    for (const [key, value] of Object.entries({
                      color: node.attrs.color,
                      bg: node.attrs.bgColor,
                      blockId: node.attrs.blockId,
                    })) {
                      if (!value) delete dataset[key];
                      else if (dataset[key] !== value) dataset[key] = value;
                    }
                    return true;
                  },
                };
              };
            },
          });
        case "callout":
          return ext.extend({ addNodeView: () => ReactNodeViewRenderer(CalloutView) });
        case "table":
          // Rendering-only node-view (the hover row/column edge controls). The
          // node spec is untouched, so the server-derived schema stays
          // byte-for-byte identical — table cells remain ProseMirror-managed
          // CRDT nodes; only the surrounding chrome is React.
          return ext.extend({ addNodeView: () => ReactNodeViewRenderer(TableView) });
        case "toggle":
          // `stopEvent` scoped to the chevron: ProseMirror ignores pointer
          // events that originate on the disclosure button, so its React
          // `onClick`/`onMouseDown` reliably flips `open` instead of PM
          // swallowing the mousedown as a node-selection (which left the
          // toggle un-collapsible). Events inside the editable summary/body
          // fall through to PM as normal — only the chevron is intercepted.
          return ext.extend({
            addNodeView: () =>
              ReactNodeViewRenderer(ToggleView, {
                stopEvent: ({ event }) =>
                  !!(event.target as HTMLElement | null)?.closest?.(
                    ".doc-toggle-chevron",
                  ),
              }),
          });
        default:
          return ext;
      }
    });
  // Tab / Shift-Tab block nesting rides on top of the schema (browser-only
  // keymap, no node/mark changes — the Yjs contract is untouched).
  //
  // Notion-style **multi-block area-select**. `BlockAreaSelect` drives the
  // gesture from pointer coords (drag from ANY area; the highlight updates LIVE
  // as it crosses blocks — see its module note on why the native-text-drag path
  // wasn't enough). `NodeRange` is kept as the supporting layer — the
  // `NodeRangeSelection` class, the full-width `.ProseMirror-selectednoderange`
  // decorations (globals.css), and the Shift-↑/↓ + Mod-A keyboard — but with
  // `key: 'Mod'` so ITS own plain-drag mousedown doesn't double-drive the
  // gesture (BlockAreaSelect owns plain drag; Cmd-drag falls through to it).
  // All three are interaction/selection only — no node/mark schema change, so
  // Yjs parity holds; the drag-move (via the grip) is gated by `editable`.
  return [
    ...mapped,
    Extension.create({
      name: "pageLinkActivation",
      addProseMirrorPlugins() {
        return [new Plugin({
          props: {
            handleDOMEvents: {
              click(view, event) {
                if (!view.editable || event.defaultPrevented || event.button !== 0 || event.shiftKey || event.altKey) return false;
                const target = event.target;
                if (!(target instanceof Element) || target.closest("[data-thread-id], [data-timecode-ms]")) return false;
                const link = target.closest("a");
                if (!link?.matches(".doc-link") || !link.getAttribute("href")?.trim()) return false;
                // A drag or long press can finish on an anchor while selecting text.
                if (view.dom.ownerDocument.getSelection()?.isCollapsed === false) return false;
                event.preventDefault();
                if (["https:", "http:", "mailto:", "tel:"].includes(link.protocol)) {
                  window.open(link.href, "_blank", "noopener,noreferrer");
                }
                return true;
              },
            },
          },
        })];
      },
    }),
    Extension.create({
      name: 'drawingClipboard',
      addProseMirrorPlugins() {
        let moving = false;
        return [new Plugin({ props: {
          handleDOMEvents: { dragstart(_view, event) {
            moving = !(event.altKey || event.ctrlKey || event.metaKey);
            queueMicrotask(() => { moving = false; });
            return false;
          } },
          transformCopied(slice, view) {
            if (moving) return slice;
            const doc = ySyncPluginKey.getState(view.state)?.doc;
            if (!doc) return slice;
            const nodes: ReturnType<typeof view.state.schema.nodeFromJSON>[] = [];
            slice.content.forEach(node => nodes.push(view.state.schema.nodeFromJSON(projectDrawingNodeJSON(doc, node.toJSON(), true))));
            return new Slice(Fragment.fromArray(nodes), slice.openStart, slice.openEnd);
          },
        } })];
      },
    }),
    BlockIndent,
    // Keep consecutive same-kind list items in ONE list after every local edit,
    // so native Tab/Shift-Tab/drag produce correct nesting + spacing instead of a
    // stack of one-item sibling wrappers (browser-only appendTransaction, no
    // schema change — Yjs parity holds).
    ListNormalizer,
    NodeRange.configure({ key: "Mod" }),
    BlockAreaSelect,
    // Cmd/Ctrl+C and Cmd/Ctrl+X for a block area selection. The gesture clears
    // the DOM selection, so the browser never fires copy/cut on its own.
    BlockSelectionClipboard,
    // Paste / drag-drop of image + file media → durable `/api/doc-files`
    // upload + embed insert. No-ops without a workspaceId (test editors).
    DocMediaPaste.configure({ workspaceId: opts?.workspaceId }),
    // Paste without formatting — Shift+Cmd/Ctrl+V. Reads the clipboard text and
    // inserts it plain via `view.pasteText`, so it bypasses the markdown-paste
    // conversion + HTML parsing. Keyboard-only, no schema change (Yjs parity).
    DocPlainPaste,
    // Notion-style smart arrows: typing `->`/`<-` becomes `→`/`←`. Pure text
    // input rule — no node/mark schema change, so Yjs parity holds.
    SmartArrows,
    // `[H:MM:SS]` citations in a recording brief become seek links. A view-only
    // DECORATION — contributes no nodes or marks, so Yjs parity holds and no
    // lockstep doc-sync deploy is needed. Inert without `timecodes`.
    timecodeDecoration(opts?.timecodes ?? {}),
  ];
}

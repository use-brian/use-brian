"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { NodeViewContent, type NodeViewProps } from "@tiptap/react";
import {
  TABLE_DEFAULT_COLUMN_WIDTH,
  TABLE_MAX_COLUMN_WIDTH,
  TABLE_MIN_COLUMN_WIDTH,
  tableColumnWidth,
} from "@use-brian/shared";

const KEYBOARD_STEP_PX = 16;

function clampWidth(width: number) {
  return Math.max(TABLE_MIN_COLUMN_WIDTH, Math.min(TABLE_MAX_COLUMN_WIDTH, Math.round(width)));
}

function measuredWidths(table: HTMLTableElement | null) {
  const row = table?.querySelector("tr");
  return row ? Array.from(row.cells, cell => cell.getBoundingClientRect().width) : [];
}

function captureWidths(table: HTMLTableElement | null) {
  // Rounding a fitted column down even a fraction of a pixel can wrap its text.
  return measuredWidths(table).map(width => clampWidth(Math.ceil(width)));
}

function resize(widths: number[], column: number, delta: number) {
  return widths.map((width, index) => index === column ? clampWidth(width + delta) : width);
}

// Set native cell attributes in a single undoable edit. The snapshot guard
// drops a stale gesture if a collaborator edited the table during the drag.
function saveWidths({ editor, getPos, node }: NodeViewProps, widths: number[]) {
  if (!editor.isEditable) return;
  const pos = getPos();
  if (typeof pos !== "number" || editor.state.doc.nodeAt(pos) !== node) return;
  const tr = editor.state.tr;
  for (let r = 0, rowPos = pos + 1; r < node.childCount; r++) {
    const row = node.child(r);
    if (row.childCount !== widths.length) return;
    let cellPos = rowPos + 1;
    for (let c = 0; c < row.childCount; c++) {
      const cell = row.child(c);
      if (cell.attrs.colspan !== 1 || cell.attrs.rowspan !== 1) return;
      if (cell.attrs.colwidth?.[0] !== widths[c]) {
        tr.setNodeAttribute(cellPos, "colwidth", [widths[c]]);
      }
      cellPos += cell.nodeSize;
    }
    rowPos += row.nodeSize;
  }
  if (tr.docChanged) editor.view.dispatch(tr);
}

export function stepColumnWidth(
  view: NodeViewProps,
  table: HTMLTableElement | null,
  column: number,
  direction: 1 | -1,
) {
  const widths = captureWidths(table);
  const next = resize(widths, column, direction * KEYBOARD_STEP_PX);
  if (next[column] !== widths[column]) saveWidths(view, next);
}

type Drag = {
  view: NodeViewProps;
  pointerId: number;
  column: number;
  startX: number;
  widths: number[];
};

/** Owns the colgroup and border controls. ProseMirror owns every row and cell. */
export function ResizableTable({ view, tableRef, label }: {
  view: NodeViewProps;
  tableRef: RefObject<HTMLTableElement | null>;
  label: string;
}) {
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<number[] | null>(null);
  const [natural, setNatural] = useState<number[]>([]);
  const firstRow = view.node.firstChild;
  const stored: (number | null)[] = [];
  firstRow?.forEach(cell => stored.push(tableColumnWidth(cell.attrs.colwidth?.[0])));
  const sized = stored.some(width => width !== null);
  const saved = sized ? stored.map(width => width ?? TABLE_DEFAULT_COLUMN_WIDTH) : null;
  const layout = drag.current?.view.node === view.node && preview ? preview : saved;

  useEffect(() => {
    const table = tableRef.current;
    if (!table || sized) return;
    const measure = () => {
      const widths = measuredWidths(table);
      setNatural(previous => {
        const unchanged = widths.length === previous.length && widths.every((width, i) => width === previous[i]);
        return unchanged ? previous : widths;
      });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(table);
    for (const cell of table.querySelector("tr")?.cells ?? []) observer.observe(cell);
    return () => observer.disconnect();
  }, [firstRow, sized, tableRef]);

  function cancel() {
    drag.current = null;
    setPreview(null);
  }

  let edge = 0;
  return (
    <div className="doc-table-grid">
      <table
        ref={tableRef}
        className="doc-table"
        style={layout ? { tableLayout: "fixed", width: layout.reduce((sum, width) => sum + width, 0) } : undefined}
      >
        {layout && (
          // Tiptap must ignore layout changes during a focused touch edit.
          <colgroup contentEditable={false}>
            {layout.map((width, i) => <col key={i} style={{ width }} />)}
          </colgroup>
        )}
        <NodeViewContent as="tbody" />
      </table>
      {view.editor.isEditable && (layout ?? natural).map((width, column) => {
        edge += width;
        const name = label.replace("{column}", String(column + 1));
        return <div
          key={column}
          className="doc-table-divider"
          data-active={drag.current?.column === column || undefined}
          style={{ left: edge }}
          role="separator" aria-orientation="vertical" aria-label={name} title={name}
          aria-valuemin={TABLE_MIN_COLUMN_WIDTH} aria-valuemax={TABLE_MAX_COLUMN_WIDTH}
          aria-valuenow={clampWidth(width)} tabIndex={0} contentEditable={false}
          onKeyDown={event => {
            if (event.key === "Escape") {
              cancel();
              return;
            }
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            event.stopPropagation();
            stepColumnWidth(view, tableRef.current, column, event.key === "ArrowRight" ? 1 : -1);
          }}
          onPointerDown={event => {
            if (event.button !== 0 || drag.current) return;
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.focus({ preventScroll: true });
            event.currentTarget.setPointerCapture?.(event.pointerId);
            drag.current = {
              view,
              column,
              pointerId: event.pointerId,
              startX: event.clientX,
              widths: captureWidths(tableRef.current),
            };
          }}
          onPointerMove={event => {
            const active = drag.current;
            if (active?.pointerId !== event.pointerId) return;
            setPreview(resize(active.widths, active.column, event.clientX - active.startX));
          }}
          onPointerUp={event => {
            const active = drag.current;
            if (active?.pointerId !== event.pointerId) return;
            const next = resize(active.widths, active.column, event.clientX - active.startX);
            if (next[column] !== active.widths[column]) saveWidths(active.view, next);
            cancel();
          }}
          onPointerCancel={cancel} onLostPointerCapture={cancel}
        />;
      })}
    </div>
  );
}

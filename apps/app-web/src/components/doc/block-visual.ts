/**
 * Pure mappers from *model-authored* visual blocks to their A2UI widget,
 * shared with the server via the browser-safe renderer subpath.
 *
 * Only the *static* sources are mapped here: a chart's inline `data` and a
 * diagram's Mermaid `code`. A chart's *live* `binding` (an entity aggregation)
 * is resolved server-side and is NOT handled in the collab editor yet —
 * `chartBlockToWidget` returns `null` for a binding-only chart so the embed
 * shows its stub instead of mis-resolving.
 *
 * [COMP:app-web/block-visual]
 */

import {
  chartDataIsRenderable as isRenderable,
  chartWidgetFromData as widgetFromData,
  diagramWidgetFromBlock,
} from "@use-brian/views-renderer/block-widgets";
import type { A2UIWidget, DiagramWidget } from "@use-brian/views-renderer";
import type { ChartBlock, ChartData, DiagramBlock } from "@/lib/api/views";

export function chartDataIsRenderable(
  chartType: ChartBlock["chartType"],
  data: ChartData | undefined,
): boolean {
  return isRenderable(chartType, data);
}

/** Project a chart block's inline `data` onto its A2UI chart widget. */
export function chartWidgetFromData(
  chartType: ChartBlock["chartType"],
  data: ChartData,
  title?: string,
): A2UIWidget {
  return widgetFromData(chartType, data, title);
}

/**
 * Build the chart widget for a chart block, or `null` when there's nothing to
 * render statically — a binding-only chart (live path not resolved in the
 * editor yet) OR a chart whose inline `data` is absent / empty
 * (`chartDataIsRenderable`). Either way the embed shows its `EmptyDataStub`.
 */
export function chartBlockToWidget(block: ChartBlock): A2UIWidget | null {
  if (!chartDataIsRenderable(block.chartType, block.data)) return null;
  return chartWidgetFromData(block.chartType, block.data!, block.title);
}

/** Project a diagram block onto its A2UI `DiagramWidget`. */
export function diagramBlockToWidget(block: DiagramBlock): DiagramWidget {
  return diagramWidgetFromBlock(block);
}

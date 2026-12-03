"use client";

import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { useT, format } from "@/lib/i18n/client";
import { listBlueprintRecords, openBlueprintRecordPage, type BlueprintRecordSummary } from "@/lib/api/views";
import { docPagePath } from "@/lib/doc-page-url";
import { confirmDialog } from "@/components/ui/confirm-dialog";

// ── Records — the blueprint's typed output rows (schema → rows) ────────

export function BlueprintRecordsSection({
  workspaceId,
  blueprintId,
}: {
  workspaceId: string;
  blueprintId: string;
}) {
  const copy = useT().brainPage.blueprints;

  const [records, setRecords] = useState<BlueprintRecordSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  const openPage = useOpenBlueprintRecord(workspaceId);

  useEffect(() => {
    let cancelled = false;
    listBlueprintRecords(workspaceId, blueprintId)
      .then((rows) => {
        if (!cancelled) setRecords(rows);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, blueprintId]);

  return (
    <>
      <div className="mt-8 flex items-center gap-3">
        <div className="h-px flex-1 bg-border/60" aria-hidden />
        <span className="text-[10px] uppercase tracking-wide text-muted-foreground/50">
          {copy.recordsTitle}
        </span>
      </div>
      <BlueprintRecordList records={records} failed={failed} {...openPage} />
    </>
  );
}

// Kept on the host: collapsing the library list must not reset a pending open.
export function useOpenBlueprintRecord(workspaceId: string) {
  const copy = useT().brainPage.blueprints;
  const router = useRouter();
  const [openingId, setOpeningId] = useState<string | null>(null);

  async function handleOpenPage(record: BlueprintRecordSummary) {
    setOpeningId(record.id);
    try {
      const { pageId } = await openBlueprintRecordPage(workspaceId, record.id);
      router.push(docPagePath(workspaceId, pageId));
    } catch {
      await confirmDialog({
        title: copy.generateErrorTitle,
        description: copy.recordOpenPageFailed,
        confirmLabel: copy.generateErrorOk,
      });
    } finally {
      setOpeningId(null);
    }
  }

  return { openingId, handleOpenPage };
}

export function BlueprintRecordList({
  records,
  failed,
  compact = false,
  openingId,
  handleOpenPage,
}: {
  records: BlueprintRecordSummary[] | null;
  failed: boolean;
  compact?: boolean;
} & ReturnType<typeof useOpenBlueprintRecord>) {
  const copy = useT().brainPage.blueprints;
  const margin = compact ? "mt-1.5" : "mt-2";
  if (failed || !records?.length) {
    return (
      <p className={cn(margin, "text-xs text-muted-foreground")}>
        {failed ? copy.recordsLoadFailed : records === null ? "…" : copy.recordsEmpty}
      </p>
    );
  }

  const sourceLabel: Record<BlueprintRecordSummary["sourceKind"], string> = {
    recording: copy.recordSourceRecording,
    brain: copy.recordSourceBrain,
    research: copy.recordSourceResearch,
    chat: copy.recordSourceChat,
    workflow: copy.recordSourceWorkflow,
  };

  return (
    <ul className={cn("flex flex-col gap-0.5", margin)}>
      {records.map((record) => (
        <li
          key={record.id}
          className={cn(
            "group/record flex items-center gap-2 rounded px-1.5 hover:bg-muted/40",
            compact ? "py-1" : "py-1.5",
          )}
        >
          <span className={cn("min-w-0 flex-1 truncate text-foreground", compact ? "text-xs" : "text-sm")}>
            {record.subject}
          </span>
          <span
            className={cn(
              "shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium",
              record.status === "complete"
                ? "border-border bg-muted/40 text-muted-foreground"
                : "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400",
            )}
            title={
              record.status === "incomplete" && record.missing.length > 0
                ? format(copy.recordMissingHint, { keys: record.missing.join(", ") })
                : undefined
            }
          >
            {record.status === "complete"
              ? copy.recordStatusComplete
              : copy.recordStatusIncomplete}
          </span>
          <span className="hidden shrink-0 text-[11px] text-muted-foreground sm:inline">
            {sourceLabel[record.sourceKind]}
          </span>
          <span className="hidden shrink-0 text-[11px] tabular-nums text-muted-foreground md:inline">
            {new Date(record.updatedAt).toLocaleDateString()}
          </span>
          <button
            type="button"
            aria-label={format(copy.recordOpenPageAria, { subject: record.subject })}
            title={copy.recordOpenPage}
            disabled={openingId === record.id}
            onClick={() => void handleOpenPage(record)}
            className={cn(
              // Visible at rest on touch (C 17): the only way a record
              // opens a page, and a phone had no way to know it existed.
              "inline-flex size-9 shrink-0 items-center justify-center rounded text-muted-foreground opacity-100 transition-opacity sm:size-6",
              "hover:bg-muted hover:text-foreground md:opacity-0 md:group-hover/record:opacity-100",
              "focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
              openingId === record.id && "opacity-60",
            )}
          >
            <ExternalLink className="size-3.5" aria-hidden />
          </button>
        </li>
      ))}
    </ul>
  );
}

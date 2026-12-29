"use client";

// [COMP:app-web/block-file]
/**
 * Phase 2 media block — `kind: 'file'`.
 *
 * The original and any requested Office rendition use protected, cache-owned
 * object URLs. Expanding the card is local UI state in the reader's Page.
 */

import { useId, useState } from "react";
import { ChevronDown, Download, File as FileIcon } from "lucide-react";
import { useT, format } from "@/lib/i18n/client";
import { MediaUploadPicker } from "./media-upload-picker";
import type { FileRef } from "./doc-file-url";
import { useFileRefMedia } from "@/lib/use-doc-media";
import { hasConvertiblePdfPreview } from "@/lib/convertible-preview";
import { PdfFrame } from "./file-preview";

type FileBlock = {
  kind: "file";
  id: string;
  ref: FileRef | null;
};

type Props = {
  block: FileBlock;
  blockId: string;
  /** Active workspace — scopes the durable `/api/doc-files` upload + read. */
  workspaceId: string;
  readOnly?: boolean;
  onChange?: (patch: Partial<FileBlock>) => void;
  onAction?: (actionId: string, params?: Record<string, unknown>) => void;
};

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function BlockFile({ block, workspaceId, readOnly, onChange }: Props) {
  if (!block.ref) {
    return (
      <MediaUploadPicker
        kind={block.kind}
        blockId={block.id}
        workspaceId={workspaceId}
        readOnly={readOnly}
        onUploaded={(ref) => onChange?.({ ref })}
      />
    );
  }

  return (
    <FileAttachment
      key={JSON.stringify([workspaceId, block.ref.bucket, block.ref.path])}
      file={block.ref}
      workspaceId={workspaceId}
    />
  );
}

function previewKind(mimeType: string, name: string) {
  const mime = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  if ((mime === "application/octet-stream" || !mime) && name.toLowerCase().endsWith(".pdf")) return "pdfRendition";
  if (hasConvertiblePdfPreview(mime, name)) return "pdfRendition";
  if (mime === "text/plain") return "text";
  return null;
}

function FileAttachment({ file, workspaceId }: { file: FileRef; workspaceId: string }) {
  const t = useT().docPage.mediaBlock;
  const [expanded, setExpanded] = useState(false);
  const previewId = useId();
  const original = useFileRefMedia(file, workspaceId);
  const kind = previewKind(original.mimeType ?? file.mimeType, file.name);
  const label = format(expanded ? t.hideFilePreview : t.previewFile, { name: file.name });
  const details = (
    <>
      <FileIcon className="size-[18px] shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-foreground" title={file.name}>{file.name}</span>
        <span className="block text-xs text-muted-foreground">{format(t.fileMeta, { size: formatBytes(file.sizeBytes) })}</span>
      </span>
    </>
  );

  return (
    <div className="rounded-md border border-border bg-muted/20">
      <div className="flex items-center gap-1 px-1">
        {kind ? (
          <button
            type="button"
            aria-label={label}
            aria-expanded={expanded}
            aria-controls={previewId}
            onClick={() => setExpanded(current => !current)}
            className="flex min-h-11 min-w-0 flex-1 md:min-h-8 items-center gap-3 rounded px-2 py-2 text-left hover:bg-muted focus-visible:outline-auto"
          >
            {details}
            <ChevronDown aria-hidden className={expanded ? "size-4 rotate-180 text-muted-foreground" : "size-4 text-muted-foreground"} />
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-3 px-2 py-2">{details}</div>
        )}
        {original.url ? (
          <a href={original.url} download={file.name} aria-label={t.downloadAria} title={t.downloadAria}
            className="grid size-11 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground md:size-8">
            <Download className="size-4" aria-hidden />
          </a>
        ) : original.loading || (kind && expanded) ? null : (
          <span className="px-2 text-xs text-muted-foreground">{t.previewUnavailable}</span>
        )}
      </div>
      {kind && (
        <div id={previewId} hidden={!expanded} className="border-t border-border bg-background">
          {expanded && <AttachmentPreview file={file} workspaceId={workspaceId} kind={kind} original={original} />}
        </div>
      )}
    </div>
  );
}

function AttachmentPreview({ file, workspaceId, kind, original }: {
  file: FileRef;
  workspaceId: string;
  kind: NonNullable<ReturnType<typeof previewKind>>;
  original: ReturnType<typeof useFileRefMedia>;
}) {
  const t = useT();
  const rendition = useFileRefMedia(kind === "pdfRendition" && original.url ? file : null, workspaceId, "pdf");
  const media = kind === "pdfRendition" && original.url ? rendition : original;
  const pdf = kind === "pdf" || kind === "pdfRendition";
  // The frame's MIME comes from the admitted response, independently of the Page's file metadata.
  if (!media.url || (pdf && previewKind(media.mimeType ?? "", "") !== "pdf")) {
    return (
      <div className="flex flex-wrap items-center gap-x-3 px-3 py-2 text-sm text-muted-foreground">
        <span role="status">{media.loading ? t.attachments.preparing : t.docPage.mediaBlock.previewUnavailable}</span>
        {Boolean(media.error) && (
          <button type="button" onClick={() => void media.refresh()} className="min-h-8 underline max-md:min-h-11">
            {t.docPage.mediaBlock.retryPreview}
          </button>
        )}
      </div>
    );
  }
  if (pdf) {
    return (
      <div className="flex h-[min(72dvh,48rem)] flex-col">
        <PdfFrame name={file.name} state={{ kind: "ready", src: media.url }} />
      </div>
    );
  }
  if (kind === "image") {
    // eslint-disable-next-line @next/next/no-img-element -- an authenticated object URL
    return <img src={media.url} alt={file.name} className="mx-auto max-h-[72dvh] max-w-full object-contain" />;
  }
  if (kind === "audio") {
    return <audio src={media.url} aria-label={file.name} controls preload="metadata" className="w-full" />;
  }
  if (kind === "video") {
    return <video src={media.url} aria-label={file.name} controls playsInline preload="metadata" className="mx-auto max-h-[72dvh] max-w-full" />;
  }
  return <iframe src={media.url} title={file.name} sandbox="" className="h-[min(50dvh,24rem)] w-full" />;
}

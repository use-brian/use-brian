"use client";

// [COMP:app-web/block-file]
/**
 * Phase 2 media block — `kind: 'file'`.
 *
 * Generic file attachment. Same durable upload + ref shape as
 * `block-image.tsx` but accepts any MIME and renders the filled state as a
 * pill (icon + name + size + download). No inline preview in v1 — PDF and
 * audio previews land in Phase 2 v2.
 *
 * Durable storage: uploads write to the permanent `workspace_files`
 * GCS-backed store via `POST /api/doc-files/:workspaceId/upload`; the ref
 * is `{ bucket: 'workspace_files', path: <fileId>, … }`.
 *
 * Download flow: the filled-state pill is an anchor pointing at the resolved
 * read URL with the `download` attribute set. A `workspace_files` ref
 * resolves through authenticated bytes with a server-bounded display lifetime.
 * The shared surface cache owns and revokes its object URL. Legacy file_cache
 * previews remain a separately audited transport.
 */

import { useT, format } from "@/lib/i18n/client";
import type { FileRef } from "./doc-file-url";
import { useFileRefSrc } from "@/lib/use-doc-media";
import { MediaBlockPicker, useMediaBlockUpload } from "./media-block-picker";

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

function FileIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className="shrink-0 text-muted-foreground"
    >
      <path d="M3 2.5h6L13 6.5v7a1 1 0 01-1 1H3a1 1 0 01-1-1v-10a1 1 0 011-1z" />
      <path d="M9 2.5V6.5h4" />
    </svg>
  );
}

function DownloadIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M8 2v8M4.5 7L8 10.5 11.5 7M3 13h10" />
    </svg>
  );
}

export function BlockFile({ block, workspaceId, readOnly, onChange }: Props) {
  const t = useT().docPage;
  const url = useFileRefSrc(block.ref, workspaceId);
  const upload = useMediaBlockUpload({ kind: block.kind, blockId: block.id, workspaceId, onChange });
  if (!block.ref) {
    return <MediaBlockPicker kind={block.kind} readOnly={readOnly} upload={upload} />;
  }

  const meta = format(t.mediaBlock.fileMeta, {
    size: formatBytes(block.ref.sizeBytes),
  });

  return (
    <div className="flex items-center gap-3 rounded-md border border-border bg-muted/20 px-3 py-2">
      <FileIcon />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm text-foreground" title={block.ref.name}>
          {block.ref.name}
        </div>
        <div className="text-xs text-muted-foreground">{meta}</div>
      </div>
      {url ? (
        <a
          href={url}
          download={block.ref.name}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={t.mediaBlock.downloadAria}
          title={t.mediaBlock.downloadAria}
          className="flex h-7 w-7 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <DownloadIcon />
        </a>
      ) : (
        <span
          aria-disabled
          className="flex h-7 items-center px-2 text-xs text-muted-foreground"
          title={t.mediaBlock.previewUnavailable}
        >
          {t.mediaBlock.previewUnavailable}
        </span>
      )}
    </div>
  );
}

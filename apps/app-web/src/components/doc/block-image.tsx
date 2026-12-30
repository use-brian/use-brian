"use client";

// [COMP:app-web/block-image]
/**
 * Phase 2 media block — `kind: 'image'`.
 *
 * Two visual states:
 *
 *   - `ref === null` → drop zone with a "Pick image" button. Clicking
 *     opens a native file picker (image/* only); on selection the file
 *     is uploaded through the durable `POST /api/doc-files/:workspaceId/upload`
 *     route. On success the block's `ref` field is set via `onChange`.
 *   - `ref` is set → `<img src={signedUrl}>` with the caption rendered
 *     below in caption-text weight. `alt` flows to the HTML attribute.
 *
 * Durable storage: doc block media is written to the permanent
 * `workspace_files` GCS-backed primitive via `/api/doc-files`, NOT the
 * transient `file_cache` chat-attachment store (7-day TTL) — a doc
 * *page* is durable, so its backing image must be too. The stored ref is
 * `{ bucket: 'workspace_files', path: <fileId>, mimeType, sizeBytes, name }`.
 * Durable refs use the protected media hook: authenticated bytes, a bounded
 * display lifetime and cache-owned object URLs. Legacy file_cache previews
 * remain a separately audited transport.
 */

import { useT } from "@/lib/i18n/client";
import { MediaUploadPicker } from "./media-upload-picker";
import type { FileRef } from "./doc-file-url";
import { useFileRefMedia } from "@/lib/use-doc-media";

type ImageBlock = {
  kind: "image";
  id: string;
  ref: FileRef | null;
  alt?: string;
  caption?: string;
};

type Props = {
  block: ImageBlock;
  blockId: string;
  /** Active workspace — scopes the durable `/api/doc-files` upload + read. */
  workspaceId: string;
  readOnly?: boolean;
  onChange?: (patch: Partial<ImageBlock>) => void;
  onAction?: (actionId: string, params?: Record<string, unknown>) => void;
};

export function BlockImage({ block, workspaceId, readOnly, onChange }: Props) {
  const t = useT().docPage;
  const { url: resolvedUrl } = useFileRefMedia(block.ref, workspaceId);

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

  // ── Filled state ────────────────────────────────────────────────────
  const url = resolvedUrl;

  return (
    <figure className="w-full">
      <div
        data-drag-handle={readOnly ? undefined : "image"}
        draggable={!readOnly}
        className={readOnly ? undefined : "cursor-grab select-none active:cursor-grabbing"}
      >
        {url ? (
          <img
            src={url}
            alt={block.alt ?? block.ref.name}
            draggable={false}
            loading="lazy"
            className="block w-full rounded-md border border-border bg-background object-contain"
          />
        ) : (
          <div className="flex w-full items-center justify-center rounded-md border border-dashed border-border bg-muted/20 px-4 py-12 text-sm text-muted-foreground">
            {t.mediaBlock.previewUnavailable}
          </div>
        )}
      </div>
      {(block.caption !== undefined || !readOnly) && (
        <figcaption className="mt-1">
          {readOnly ? (
            block.caption ? (
              <span className="text-xs text-muted-foreground">{block.caption}</span>
            ) : null
          ) : (
            <input
              type="text"
              defaultValue={block.caption ?? ""}
              placeholder={t.mediaBlock.captionPlaceholder}
              onBlur={(e) => {
                const next = e.target.value;
                if (next !== (block.caption ?? "")) {
                  onChange?.({ caption: next });
                }
              }}
              className="w-full border-0 bg-transparent px-0 py-0 text-[16px] text-muted-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-0 md:text-xs"
            />
          )}
        </figcaption>
      )}
    </figure>
  );
}

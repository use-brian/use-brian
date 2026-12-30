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
 *   - `ref` is set → load protected bytes near the viewport. The caption
 *     stays mounted independently of the preview.
 *
 * Durable storage: doc block media is written to the permanent
 * `workspace_files` GCS-backed primitive via `/api/doc-files`, NOT the
 * transient `file_cache` chat-attachment store (7-day TTL) — a doc
 * *page* is durable, so its backing image must be too. The stored ref is
 * `{ bucket: 'workspace_files', path: <fileId>, mimeType, sizeBytes, name }`.
 * Durable refs use the protected media hook: authenticated bytes, a bounded
 * display lifetime and cache-owned object URLs. Legacy file_cache previews
 * use the same lifetime with a separate transport.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Skeleton } from "@/components/skeleton";
import { useT } from "@/lib/i18n/client";
import { MediaUploadPicker } from "./media-upload-picker";
import { isTransientMediaError, type FileRef } from "./doc-file-url";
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
    <figure className="w-full">
      <div
        data-drag-handle={readOnly ? undefined : "image"}
        draggable={!readOnly}
        className={readOnly ? undefined : "cursor-grab select-none active:cursor-grabbing"}
      >
        <ImageViewport file={block.ref} workspaceId={workspaceId} alt={block.alt ?? block.ref.name} />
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

type PreviewProps = { file: FileRef; workspaceId: string; alt: string };

function ImageViewport(props: PreviewProps) {
  const [near, setNear] = useState(false);
  const [aspectRatio, setAspectRatio] = useState(16 / 9);

  // Native lazy loading starts too late: the protected hook already fetched
  // the blob. Mount the read and its renewals only near the viewport.
  const observe = useCallback((host: HTMLDivElement | null) => {
    if (!host) return;
    if (typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    let initial = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new IntersectionObserver(entries => {
      const latest = entries.at(-1);
      if (!latest) return;
      clearTimeout(timer);
      // Start the initial viewport immediately. Skip blocks that just pass
      // through during a fast scroll or a jump to the end of a long Page.
      if (initial || !latest.isIntersecting) setNear(latest.isIntersecting);
      else timer = setTimeout(() => setNear(true), 120);
      initial = false;
    }, { rootMargin: "400px 0px" });
    observer.observe(host);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, []);

  // Preserve the measured space when unloading an image above the reader.
  return (
    <div ref={observe} className="w-full rounded-md bg-muted/20" style={{ aspectRatio }}>
      {near ? <ImagePreview {...props} onMeasure={setAspectRatio} /> : (
        <div role="img" aria-label={props.alt} />
      )}
    </div>
  );
}

function ImagePreview({ file, workspaceId, alt, onMeasure }: PreviewProps & { onMeasure: (ratio: number) => void }) {
  const t = useT().docPage.mediaBlock;
  const { url, loading, error, refresh } = useFileRefMedia(file, workspaceId);
  // A failed cold read stays in the cache until explicitly refreshed. Try once
  // per outage, then wait for connectivity or a deliberate retry.
  const retried = useRef<typeof refresh | null>(null);
  useEffect(() => {
    if (url) retried.current = null;
    if (loading || !isTransientMediaError(error)) return;
    const retry = () => {
      retried.current = refresh;
      void refresh();
    };
    const timer = retried.current === refresh ? undefined : setTimeout(retry, 2000);
    window.addEventListener("online", retry);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("online", retry);
    };
  }, [url, loading, error, refresh]);

  if (url) {
    return (
      // eslint-disable-next-line @next/next/no-img-element -- authenticated object URL
      <img
        src={url}
        alt={alt}
        draggable={false}
        onLoad={({ currentTarget: image }) => {
          if (image.naturalWidth && image.naturalHeight) onMeasure(image.naturalWidth / image.naturalHeight);
        }}
        className="block size-full rounded-md border border-border bg-background object-contain"
      />
    );
  }
  if (loading) return <Skeleton className="size-full rounded-md" />;
  return (
    <div className="flex size-full flex-wrap items-center justify-center gap-x-3 rounded-md border border-dashed border-border px-4 text-sm text-muted-foreground">
      <span role="status">{t.previewUnavailable}</span>
      {Boolean(error) && (
        <button type="button" onClick={() => void refresh()} className="min-h-8 underline max-md:min-h-11">
          {t.retryPreview}
        </button>
      )}
    </div>
  );
}

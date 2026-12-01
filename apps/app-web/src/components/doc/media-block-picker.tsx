"use client";

import { publicRuntimeConfig } from "@/lib/runtime-public-config";
import { useEffect, useRef, useState } from "react";
import { useT, format } from "@/lib/i18n/client";
import { authFetch } from "@/lib/auth-fetch";
import { hasPendingMediaUpload, takeMediaUpload } from "./doc-media-uploads";
import type { FileRef } from "./doc-file-url";
import { UploadSpinner } from "./upload-spinner";

const API_URL = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";

/** Call at block scope: a ref change must neither reset upload state nor reclaim a drop. */
export function useMediaBlockUpload({ kind, blockId, workspaceId, onChange }: {
  kind: "image" | "file";
  blockId: string;
  workspaceId: string;
  onChange?: (patch: { ref: FileRef }) => void;
}) {
  const t = useT().docPage;
  const inputRef = useRef<HTMLInputElement | null>(null);
  // Seed `uploading` from the drop registry so a drag-dropped block paints its
  // "Uploading…" state on the very first render (no flash of the empty picker).
  const [uploading, setUploading] = useState(() => hasPendingMediaUpload(blockId));
  const [uploadingName, setUploadingName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Drag-drop / paste hand-off: `doc-media-paste.ts` inserts this empty block
  // and stashes the dropped file under `blockId`. Claim it on mount and run
  // the same upload the picker uses, so the progress shows on the block.
  useEffect(() => {
    const queued = takeMediaUpload(blockId);
    if (queued) void handleFile(queued);
    // Mount-only: the file is claimed once; deps would re-run on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleFiles(files: FileList | null): void {
    const file = files?.[0];
    if (file) void handleFile(file);
  }

  async function handleFile(file: File): Promise<void> {
    if (kind === "image" && !file.type.startsWith("image/")) {
      setError(t.mediaBlock.imageOnlyError);
      return;
    }
    setError(null);
    setUploadingName(file.name);
    setUploading(true);
    try {
      const form = new FormData();
      form.append("files", file);
      const res = await authFetch(
        `${API_URL}/api/doc-files/${workspaceId}/upload`,
        { method: "POST", body: form },
      );
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
      }
      const data = (await res.json()) as {
        files: Array<{
          id?: string;
          name?: string;
          mimeType?: string;
          sizeBytes?: number;
          error?: string;
        }>;
      };
      const first = data.files?.[0];
      if (!first || first.error || !first.id) {
        throw new Error(first?.error ?? t.mediaBlock.uploadFailed);
      }
      // The /api/doc-files route writes to the permanent `workspace_files`
      // GCS-backed store; encode that sink in `bucket` so `useFileRefSrc()`
      // resolves it through the protected byte projection.
      onChange?.({
        ref: {
          bucket: "workspace_files",
          path: first.id,
          mimeType: first.mimeType ?? file.type ?? "application/octet-stream",
          sizeBytes: first.sizeBytes ?? file.size,
          name: first.name ?? file.name,
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
      setUploadingName(null);
    }
  }

  return { inputRef, uploading, uploadingName, error, handleFiles };
}

export function MediaBlockPicker({ kind, readOnly, upload }: {
  kind: "image" | "file";
  readOnly?: boolean;
  upload: ReturnType<typeof useMediaBlockUpload>;
}) {
  const t = useT().docPage;
  const { inputRef, uploading, uploadingName, error, handleFiles } = upload;
  return (
    <div className="w-full">
      <button
        type="button"
        disabled={readOnly || uploading}
        onClick={() => inputRef.current?.click()}
        className={`flex w-full items-center justify-center gap-2 rounded-md border border-dashed border-border bg-muted/20 px-4 ${kind === "image" ? "py-8" : "py-6"} text-sm text-muted-foreground transition-colors hover:bg-muted/40 disabled:cursor-not-allowed disabled:opacity-60`}
      >
        {uploading ? (
          <span className="flex items-center gap-2">
            <UploadSpinner />
            {uploadingName
              ? format(t.mediaBlock.uploadingNamed, { name: uploadingName })
              : t.mediaBlock.uploading}
          </span>
        ) : (
          kind === "image" ? t.mediaBlock.uploadImage : t.mediaBlock.uploadFile
        )}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={kind === "image" ? "image/*" : undefined}
        className="hidden"
        onChange={(e) => {
          void handleFiles(e.target.files);
          // Allow re-picking the same file on retry.
          e.target.value = "";
        }}
      />
      {error && (
        <p className="mt-2 text-xs text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

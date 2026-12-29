"use client";

// [COMP:app-web/media-uploads]
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { DOC_FILE_LIMIT_BYTES } from "@use-brian/shared";
import { authFetch } from "@/lib/auth-fetch";
import { format, useT } from "@/lib/i18n/client";
import { publicRuntimeConfig } from "@/lib/runtime-public-config";
import type { FileRef } from "./doc-file-url";
import { hasPendingMediaUpload, takeMediaUpload } from "./doc-media-uploads";
import { UploadSpinner } from "./upload-spinner";

const API_URL = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";
const uploadResponse = z.object({
  files: z.array(z.object({
    id: z.string().min(1).optional(),
    name: z.string().optional(),
    mimeType: z.string().optional(),
    sizeBytes: z.number().nonnegative().optional(),
    error: z.string().optional(),
    code: z.string().optional(),
  })),
});

type Props = {
  kind: "image" | "file";
  blockId: string;
  workspaceId: string;
  readOnly?: boolean;
  onUploaded: (ref: FileRef) => void;
};

export function MediaUploadPicker({ kind, blockId, workspaceId, readOnly, onUploaded }: Props) {
  const dict = useT();
  const t = dict.docPage.mediaBlock;
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploadingName, setUploadingName] = useState<string | null>(() =>
    hasPendingMediaUpload(blockId) ? "" : null,
  );
  const [error, setError] = useState<string | null>(null);

  // Claim a drop or paste once. Subsequent selections use the same path.
  useEffect(() => {
    const queued = takeMediaUpload(blockId);
    if (queued) void upload(queued);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blockId]);

  async function upload(file: File) {
    setError(null);
    setUploadingName(file.name);
    try {
      if (kind === "image" && !file.type.startsWith("image/")) return setError(t.imageOnlyError);
      const recording = file.type.startsWith("audio/") || file.type.startsWith("video/");
      const tooLarge = format(recording ? t.recordingTooLarge : t.fileTooLarge, {
        limit: DOC_FILE_LIMIT_BYTES / (1024 * 1024),
      });
      if (file.size >= DOC_FILE_LIMIT_BYTES) return setError(tooLarge);

      const form = new FormData();
      form.append("files", file);
      const response = await authFetch(`${API_URL}/api/doc-files/${workspaceId}/upload`, {
        method: "POST", body: form,
      });
      if (response.status === 413) return setError(tooLarge);
      if (response.status === 403) return setError(t.uploadDenied);
      if (!response.ok) return setError(t.uploadFailed);

      const first = uploadResponse.parse(await response.json()).files[0];
      if (first?.code === "read_only") return setError(t.uploadDenied);
      if (first?.code === "quota_exceeded") return setError(t.storageFull);
      if (first?.code === "unsupported_type") {
        return setError(file.type.startsWith("video/") ? dict.attachments.videoUnsupported : t.unsupportedFile);
      }
      if (!first?.id || first.error || first.code) return setError(t.uploadFailed);
      onUploaded({
        bucket: "workspace_files",
        path: first.id,
        mimeType: first.mimeType ?? file.type,
        sizeBytes: first.sizeBytes ?? file.size,
        name: first.name ?? file.name,
      });
    } catch {
      setError(t.uploadFailed);
    } finally {
      setUploadingName(null);
    }
  }

  return (
    <div className="w-full">
      <button
        type="button"
        disabled={readOnly || uploadingName !== null}
        onClick={() => inputRef.current?.click()}
        className={`flex w-full items-center justify-center gap-2 rounded-md border border-dashed border-border bg-muted/20 px-4 ${kind === "image" ? "py-8" : "py-6"} text-sm text-muted-foreground transition-colors hover:bg-muted/40 disabled:cursor-not-allowed disabled:opacity-60`}
      >
        {uploadingName !== null ? (
          <span className="flex items-center gap-2">
            <UploadSpinner />
            {uploadingName ? format(t.uploadingNamed, { name: uploadingName }) : t.uploading}
          </span>
        ) : kind === "image" ? t.uploadImage : t.uploadFile}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={kind === "image" ? "image/*" : undefined}
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void upload(file);
          event.target.value = "";
        }}
      />
      {error && <p className="mt-2 text-xs text-destructive" role="alert">{error}</p>}
    </div>
  );
}

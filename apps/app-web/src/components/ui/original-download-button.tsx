"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { authFetch } from "@/lib/auth-fetch";
import { useT } from "@/lib/i18n/client";
import { publicRuntimeConfig } from "@/lib/runtime-public-config";
import { useOptionalWorkspaceContext } from "@/lib/workspace-context";

const API_URL = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";

type DownloadState = { scope: string; status: "preparing" | "failed" };

/** Hand off an authorized attachment outside the renderer. [COMP:app-web/original-download] */
export function OriginalDownloadButton({ workspaceId, id, kind, mime, compact = false }: {
  workspaceId: string;
  id: string;
  kind: "file" | "recording";
  mime?: string;
  compact?: boolean;
}) {
  const t = useT();
  const workspace = useOptionalWorkspaceContext();
  const path = kind === "file"
    ? `/api/doc-files/${encodeURIComponent(workspaceId)}/${encodeURIComponent(id)}/download`
    : `/api/recordings/${encodeURIComponent(id)}/download`;
  const scope = workspace?.workspaceId === workspaceId ? `${workspace.me.id}:${workspaceId}:${path}` : null;
  const labels = t.brainPage.detailDrawer.filePreview;
  const label = kind === "file" ? labels.download : t.recordings.downloadOriginal;
  const hasAudioOption = mime?.startsWith("video/") ?? false;
  const [download, setDownload] = useState<DownloadState | null>(null);
  const request = useRef<AbortController | null>(null);
  const status = download?.scope === scope ? download?.status : undefined;

  useLayoutEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, [scope]);

  async function startDownload(format: "original" | "audio" = "original") {
    if (!scope || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setDownload({ scope, status: "preparing" });
    const timeout = window.setTimeout(() => controller.abort(), 15_000);

    try {
      const urlPath = format === "audio" ? `${path}?format=audio` : path;
      const response = await authFetch(`${API_URL}${urlPath}`, { signal: controller.signal });
      if (!response.ok) throw new Error("download_unavailable");
      const ticket = await response.json();
      if (controller.signal.aborted) throw new Error("download_interrupted");
      const url = new URL(ticket.url);
      if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password
        || typeof ticket.fileName !== "string" || !ticket.fileName
        || !(Date.parse(ticket.expiresAt) > Date.now())) {
        throw new Error("invalid_download_ticket");
      }

      const link = document.createElement("a");
      link.href = url.href;
      link.download = ticket.fileName;
      // A rejected stream can respond with an error page instead of an attachment.
      if (format === "audio") link.target = "_blank";
      link.rel = "noopener noreferrer";
      document.body.append(link);
      try { link.click(); } finally { link.remove(); }
      setDownload(null);
    } catch {
      if (request.current === controller) setDownload({ scope, status: "failed" });
    } finally {
      window.clearTimeout(timeout);
      if (request.current === controller) request.current = null;
    }
  }

  const disabled = !scope || status === "preparing";
  const trigger = (
    <Button
      type="button"
      variant="outline"
      size={compact ? "icon" : "default"}
      className="focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={compact ? label : undefined}
      title={compact ? label : undefined}
      disabled={disabled}
      onClick={hasAudioOption ? undefined : () => void startDownload()}
    >
      <Download aria-hidden="true" />
      {!compact && label}
      {hasAudioOption && !compact && <ChevronDown className="size-3" aria-hidden="true" />}
    </Button>
  );

  return (
    <div className="flex min-w-0 flex-col items-start gap-1.5">
      {hasAudioOption ? (
        <DropdownMenu>
          <DropdownMenuTrigger render={trigger} disabled={disabled} />
          <DropdownMenuContent align={compact ? "end" : "start"} className="max-w-[calc(100vw-1rem)]">
            <DropdownMenuItem className="max-md:min-h-11 [@media(pointer:coarse)]:min-h-11" onClick={() => void startDownload()}>
              {labels.downloadOriginal}
            </DropdownMenuItem>
            <DropdownMenuItem className="max-md:min-h-11 [@media(pointer:coarse)]:min-h-11" onClick={() => void startDownload("audio")}>
              {labels.downloadAudioOnly}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : trigger}
      {status === "preparing" && (
        <span role="status" className="text-xs text-muted-foreground">{labels.preparingDownload}</span>
      )}
      {status === "failed" && (
        <span role="alert" className="text-xs text-destructive">{t.chat.fileAttachments.downloadFailed}</span>
      )}
    </div>
  );
}

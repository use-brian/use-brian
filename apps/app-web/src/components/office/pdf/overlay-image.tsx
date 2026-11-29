"use client";

import { useDocMedia } from "@/lib/use-doc-media";

/** Session-owned files retain their canonical private-file gate and short lease. */
export function PdfOverlayImage({ workspaceId, resourceId, label }: { workspaceId: string; resourceId: string; label: string }) {
  const { url } = useDocMedia(workspaceId, resourceId);
  return url ? <img data-pdf-overlay-image src={url} alt={label} draggable={false} className="pointer-events-none size-full object-fill" /> : <span>{label}</span>;
}

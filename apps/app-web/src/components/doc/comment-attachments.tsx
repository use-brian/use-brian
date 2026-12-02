import * as React from "react";
import { useT } from "@/lib/i18n/client";
import { useRecordingUpload } from "@/lib/recordings/use-recording-upload";
import { useFileAttachments } from "@/lib/use-file-attachments";

type PendingRecording = { recordingId: string; title: string };

/** Stage media without transcription. Each composer owns when to enable AI,
 * which assistant/session to bind, and when a submitted draft can be cleared. */
export function useCommentAttachments({ workspaceId, assistantId, routeMedia, getSessionId }: {
  workspaceId: string;
  assistantId: string;
  routeMedia: boolean;
  getSessionId?: () => string | undefined;
}) {
  const rec = useRecordingUpload(workspaceId, assistantId);
  const [pendingRecordings, setPendingRecordings] = React.useState<PendingRecording[]>([]);
  const att = useFileAttachments(getSessionId, routeMedia ? {
    onRouteMedia: async (files) => {
      for (const file of files) {
        const staged = await rec.stage(file);
        if (staged) {
          const { recordingId, title } = staged;
          setPendingRecordings(prev => [...prev, { recordingId, title }]);
        }
      }
    },
  } : undefined);
  return { rec, att, pendingRecordings, setPendingRecordings };
}

export function StagedRecordingChips({ recordings, renderAction }: {
  recordings: PendingRecording[];
  renderAction?: (recording: PendingRecording) => React.ReactNode;
}) {
  const t = useT().recordings;
  if (!recordings.length) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1.5">
      {recordings.map(r => (
        <span key={r.recordingId} className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground">
          <span aria-hidden>◉</span>
          {t.chatStagedChip.replace("{name}", r.title)}
          {renderAction?.(r)}
        </span>
      ))}
    </div>
  );
}

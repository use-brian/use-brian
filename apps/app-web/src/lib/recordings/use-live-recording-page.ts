"use client";

/** Pre-flight destination selection plus sequential live-window streaming. */

import { createElement, useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import {
  LIVE_NEW_ROOT,
  LIVE_MEETING_NOTES,
  LiveRecordingPicker,
  liveNewUnder,
  liveUseExisting,
} from "@/components/recordings/live-recording-picker";
import { useT } from "@/lib/i18n/client";
import { listViews } from "@/lib/api/views";
import { listContextProjects } from "@/lib/api/context-scopes";
import { canWriteProjectPage, projectDisplayName } from "@/components/projects/project-display";
import {
  startLiveRecordingPage,
  streamLiveRecordingWindow,
  type LiveRecordingPage,
} from "@/lib/api/recordings";
import { dispatchLiveTranscriptWindow } from "@/lib/recordings/live-transcript-events";
import { docPagePath } from "@/lib/doc-page-url";
import type { SearchableSelectItem } from "@/components/ui/searchable-select";

export type LiveWindow = {
  blob: Blob;
  mime: string;
  startMs: number;
  endMs: number;
  microphone?: { blob: Blob; mime: string };
  interactionSource?: "microphone" | "mixed";
  discontinuity?: boolean;
};

export function decodeLiveDestination(value: string): {
  destination: "new" | "existing" | "meeting-notes" | "project";
  sharedProjectId?: string;
  pageId?: string;
  parentPageId?: string | null;
} {
  if (value === LIVE_MEETING_NOTES) return { destination: "meeting-notes" };
  if (value.startsWith("project:")) {
    return { destination: "project", sharedProjectId: value.slice("project:".length) };
  }
  if (value.startsWith("existing:")) {
    return { destination: "existing", pageId: value.slice("existing:".length) };
  }
  if (value.startsWith("new:") && value !== LIVE_NEW_ROOT) {
    return { destination: "new", parentPageId: value.slice("new:".length) };
  }
  return { destination: "new", parentPageId: null };
}

export function useLiveRecordingPage(workspaceId: string, assistantId: string) {
  const t = useT().recorder;
  const router = useRouter();
  const failedWindowsRef = useRef(new WeakMap<LiveRecordingPage, number>());

  const prepare = useCallback(async (navigate = true): Promise<LiveRecordingPage | null> => {
    const signal = AbortSignal.timeout(5_000);
    const [pages, projects] = await Promise.all([
      listViews({ workspaceId, state: "saved", signal }).catch(() => []),
      listContextProjects(workspaceId, false, signal).catch(() => []),
    ]);
    const items: SearchableSelectItem[] = [
      { value: LIVE_MEETING_NOTES, label: t.liveMeetingNotesFolder },
      { value: LIVE_NEW_ROOT, label: t.liveNewRoot },
      ...projects.filter(canWriteProjectPage).map((project) => ({
        value: `project:${project.id}`,
        label: t.liveNewInProject.replace("{project}", projectDisplayName(project)),
      })),
      ...pages.map((page) => ({
        value: liveNewUnder(page.id),
        label: t.liveNewUnder.replace("{page}", page.name),
      })),
      ...pages.map((page) => ({
        value: liveUseExisting(page.id),
        label: t.liveUseExisting.replace("{page}", page.name),
      })),
    ];
    let choice = LIVE_MEETING_NOTES;
    const confirmed = await confirmDialog({
      title: t.liveConfirmTitle,
      description: t.liveConfirmBody,
      confirmLabel: t.liveConfirmAction,
      content: createElement(LiveRecordingPicker, {
        items,
        initial: choice,
        onChange: (value: string) => {
          choice = value;
        },
      }),
    });
    if (!confirmed) return null;
    const page = await startLiveRecordingPage({
      workspaceId,
      ...decodeLiveDestination(choice),
      ...(choice === LIVE_MEETING_NOTES ? { folderName: t.meetingNotesFolderName } : {}),
    });
    failedWindowsRef.current.set(page, 0);
    // The sidebar lists only refetch on their own mutation handlers plus this
    // bus — a page created server-side by /live/start is otherwise invisible
    // until the user navigates away and back (the mount-only-fetch trap,
    // realtime-sync.md). Same event the chat-created-draft path fires.
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("doc:draft-created"));
    }
    if (navigate) router.push(docPagePath(workspaceId, page.pageId));
    return page;
  }, [router, t, workspaceId]);

  const streamWindow = useCallback(async (win: LiveWindow, page: LiveRecordingPage): Promise<void> => {
    const missedBefore = failedWindowsRef.current.get(page) ?? 0;
    try {
      if (win.blob.size === 0) throw new Error("empty live window")
      const chunkId = crypto.randomUUID();
      const result = await streamLiveRecordingWindow({
        workspaceId,
        assistantId,
        page,
        chunkId,
        missedWindows: missedBefore,
        ...win,
      });
      failedWindowsRef.current.set(page, 0);
      // Same-tab pane append (other tabs converge via the pane's poll).
      if (result.interactionError) page.onInteractionGap?.();
      if (!result.duplicate) {
        dispatchLiveTranscriptWindow({
          pageId: page.pageId,
          chunkId,
          offsetMs: win.startMs,
          durationMs: win.endMs - win.startMs,
          missedBefore,
          lines: result.lines ?? (result.transcript ? [{ speaker: null, text: result.transcript }] : []),
        });
      }
    } catch {
      if (page.interactionCaptureId) page.onInteractionGap?.();
      // Window failures are isolated. The durable local recording continues,
      // and the next independently-decodable window still gets a chance.
      failedWindowsRef.current.set(page, missedBefore + 1);
    }
  }, [assistantId, workspaceId]);

  return { prepare, streamWindow };
}

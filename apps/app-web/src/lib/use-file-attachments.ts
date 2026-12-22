"use client";


import { publicRuntimeConfig } from "@/lib/runtime-public-config";
/**
 * Shared chat-attachment state for every doc surface where a human chats
 * with the AI: the side-panel / mobile `FloatingChat` and the comment
 * composers (`PageComments`, `CommentThreadBody`). Mirrors the upload flow in
 * `apps/web`'s chat composer.
 *
 * Lifecycle of one attachment:
 *   1. `upload()` stages optimistic chips (status `uploading`, local preview
 *      URL for images) and POSTs the raw files to `/api/files/upload`
 *      (multipart, field `files`). That endpoint parses + caches each file in
 *      `file_cache` (transient, 7-day TTL) and returns a `fileId` per file.
 *   2. The returned ids are matched back to the staged chips by order; each
 *      flips to `done` (with its `fileId`) or `error`.
 *   3. The host reads `fileIds()` on send and passes them in the `/api/chat`
 *      body. The chat route turns them into model content blocks, so the
 *      file's information is extracted and fed into the prompt. The assistant
 *      then decides whether to persist a lasting-value file to the
 *      `workspace_files` primitive via `fileWrite`.
 *
 * The hook owns NO send logic — the host wires `fileIds()` into its own
 * `/api/chat` call and calls `clear()` afterwards.
 *
 * Where the chips live: a chat presentation passes the conversation's
 * `AttachmentTray` (`lib/chat/conversation-attachments.ts`), so ready chips
 * survive the presentation unmounting and every mounted presentation of one
 * composer shares them; an upload in flight then completes into its tray
 * after unmount. Without a tray the chips are local to the mounted component
 * and an unmount drops in-flight results, as before.
 *
 * [COMP:app-web/file-attachments]
 */

import * as React from "react";
import { authFetch } from "@/lib/auth-fetch";
import { currentOfflineWriteAuthority, pinOfflineWriteSession, sameOfflineWriteAuthority } from "@/lib/offline/application-write-authority";
import { useT } from "@/lib/i18n/client";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { createAttachmentTray, type AttachmentTray } from "@/lib/chat/conversation-attachments";

const API_URL = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";

/**
 * Client-side upload ceiling. Mirrors the backend `MAX_FILE_SIZE` in
 * `packages/api/src/routes/files.ts` (20 MB) so an oversized file is rejected
 * with a clear chip here instead of dying as an opaque Cloud Run 413 (its
 * platform 32 MiB request cap) or a generic 500 from the multer limit. Video is
 * rejected regardless of size (the route's mime allowlist excludes `video/`);
 * a host that supplies `onRouteMedia` diverts video to the recordings pipeline
 * (direct-to-GCS staging; processing is a later explicit action) instead. See docs/architecture/features/files.md
 * -> "Client-side upload guard" and docs/architecture/media/transcription.md.
 */
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

type AttachmentStatus = "uploading" | "done" | "error";

export type Attachment = {
  /** Stable client id — the chip key + reconciliation handle. */
  localId: string;
  /** Server `file_cache` id, present once `status === "done"`. */
  fileId?: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  /**
   * Object URL for image thumbnails and image/PDF in-app previews; revoked on
   * remove / clear (ready chips hand theirs to the sent message on detach).
   */
  previewUrl?: string;
  status: AttachmentStatus;
  error?: string;
};

export type FileAttachmentsApi = {
  tray: AttachmentTray;
  attachments: Attachment[];
  /** True while any file is still uploading — hosts block send on this. */
  uploading: boolean;
  /** True when at least one attachment is uploaded and ready to send. */
  hasReady: boolean;
  /** Ready (`done`) file ids, for the `/api/chat` body. */
  fileIds: () => string[];
  upload: (files: FileList | File[]) => Promise<void>;
  remove: (localId: string) => void;
  clear: () => void;
  /**
   * Empty the tray on send WITHOUT revoking the ready (`done`) chips' preview
   * object URLs — ownership of those URLs transfers to the just-sent user
   * message, which renders them as thumbnails until a reload rebuilds the image
   * from the server-persisted copy. Uploading / errored chips are dropped and
   * their URLs revoked as usual. The host snapshots the chips it needs from
   * `attachments` (same render) before calling this, so it returns nothing.
   * `clear()` (revokes everything) is still the right call for an abandoned tray.
   */
  detach: () => void;
  /**
   * Restore already-uploaded draft chips without re-uploading or reprocessing,
   * into this hook's tray or into `into` (a recovery draft's own conversation).
   */
  restore: (saved: Attachment[], into?: AttachmentTray | null) => void;
};

type UploadResponse = {
  sessionId?: string;
  files: Array<{
    id?: string;
    error?: string;
    /** Present for PDFs: the cheap page-count probe run at upload time. */
    pdfPageCount?: number;
    /** Over the page threshold on a metered backend — ask before reading it. */
    needsReadConfirm?: boolean;
  }>;
};

// ── Pure reconciliation helpers (unit-tested without a DOM) ──────────

/**
 * Fold an upload response back into the attachment list. The response files
 * are in the insertion order of stagedLocalIds, not the remaining tray order:
 * a chip may be removed while its batch uploads. Match by original local ID
 * so removing one file never assigns its response to a different attachment.
 */
export function applyUploadResult(
  prev: Attachment[],
  stagedLocalIds: ReadonlySet<string>,
  responseFiles: ReadonlyArray<{ id?: string; error?: string }>,
): Attachment[] {
  const next = [...prev];
  const byLocalId = new Map(
    [...stagedLocalIds].map((id, index) => [id, responseFiles[index]]),
  );
  for (let i = 0; i < next.length; i++) {
    const result = byLocalId.get(next[i].localId);
    if (!result) continue;
    next[i] =
      result.error || !result.id
        ? { ...next[i], status: "error", error: result.error ?? "upload failed" }
        : { ...next[i], fileId: result.id, status: "done" };
  }
  return next;
}

/** Mark every chip in the staged batch as failed (whole-request error). */
export function markStagedError(
  prev: Attachment[],
  stagedLocalIds: ReadonlySet<string>,
  message: string,
): Attachment[] {
  return prev.map((a) =>
    stagedLocalIds.has(a.localId) ? { ...a, status: "error" as const, error: message } : a,
  );
}

/**
 * The ready (`done`, uploaded) chips — the ones that ride the send and whose
 * previews the sent message adopts. The single definition of "handed off";
 * both `readyFileIds` (turn body) and `previewUrlsToRevokeOnDetach` (which URLs
 * to keep alive) derive from it, so the revoke side can never disagree with the
 * snapshot side and orphan-revoke a URL the message still shows.
 */
export function readyAttachments(
  attachments: ReadonlyArray<Attachment>,
): Attachment[] {
  return attachments.filter((a) => a.status === "done" && !!a.fileId);
}

/** Ready (`done`) file ids, in chip order. */
export function readyFileIds(attachments: ReadonlyArray<Attachment>): string[] {
  return readyAttachments(attachments).map((a) => a.fileId!);
}

/**
 * The preview object URLs to revoke when the tray is detached on send: every
 * chip's URL EXCEPT the ready ones, whose URLs are handed to the sent message
 * and must stay valid for the thumbnail. Pure — unit-tested without a DOM.
 */
export function previewUrlsToRevokeOnDetach(
  attachments: ReadonlyArray<Attachment>,
): string[] {
  const keep = new Set(readyAttachments(attachments).map((a) => a.localId));
  return attachments
    .filter((a) => !!a.previewUrl && !keep.has(a.localId))
    .map((a) => a.previewUrl!);
}

/** Why a file was kept out of the `/api/files/upload` POST. */
type RejectReason = "too_large" | "video_unsupported";

export type PartitionedUpload = {
  /** Files that go through the normal cache upload. */
  attach: File[];
  /** Video handed to the recordings pipeline (only when the host can route). */
  media: File[];
  /** Files never POSTed — surfaced as clear error chips instead of a 413. */
  rejected: Array<{ file: File; reason: RejectReason }>;
};

/**
 * Audio at or above this DURATION routes to the recording pipeline (a real
 * recording), not the inline voice-note path — when the host wired
 * `onRouteMedia`. The fork asks "is this a meeting or a quick note", which is a
 * question about length, so it is answered with length. A short note stays
 * inline (transcribe-and-discard is exactly right for it, and spawning a brief
 * page + surcharge for 10 seconds would be absurd).
 *
 * Server-side ffprobe still measures the authoritative duration for billing —
 * this client probe only decides routing.
 */
export const RECORDING_AUDIO_MIN_DURATION_SEC = 120;

/**
 * Size FALLBACK for the routing fork, used only when the real duration cannot
 * be read (exotic codec, probe error, probe timeout).
 *
 * This was the primary rule and it was wrong: bytes are bitrate-dependent, so
 * 5 MB is ~9 min of 74 kbps speech but only 2.6 min at 256 kbps and 21 min at
 * 32 kbps. The same 10-minute meeting routed differently depending on the
 * encoder, and a short high-bitrate note could be promoted to a recording.
 * Duration is the honest signal; this survives as a one-directional degradation
 * because an unreadable 200 MB file is still obviously a meeting, and dropping
 * it into the 20 MB cache lane would just reject it.
 */
export const RECORDING_AUDIO_MIN_BYTES = 5 * 1024 * 1024;

/** Cap on the metadata probe so a hostile/broken file cannot hang an upload. */
const DURATION_PROBE_TIMEOUT_MS = 5_000;

/**
 * Read a media file's duration in seconds WITHOUT uploading or decoding it:
 * point an `<audio preload="metadata">` at an object URL and wait for the
 * header. Resolves `null` when the browser cannot read the codec, the probe
 * errors, or it exceeds `DURATION_PROBE_TIMEOUT_MS` — callers treat `null` as
 * "unknown" and fall back to size, never as "zero".
 *
 * The object URL is revoked on every exit path; leaking one pins the whole file
 * in memory for the life of the document, which for a 500 MB meeting matters.
 */
async function probeAudioDurationSec(file: File): Promise<number | null> {
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") {
    return null;
  }
  const url = URL.createObjectURL(file);
  const el = document.createElement("audio");
  try {
    return await new Promise<number | null>((resolve) => {
      let settled = false;
      const finish = (v: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      };
      const timer = setTimeout(() => finish(null), DURATION_PROBE_TIMEOUT_MS);
      el.preload = "metadata";
      el.onloadedmetadata = () => {
        const d = el.duration;
        // A stream with an unknown header reports Infinity or NaN; both mean
        // "could not read", not "instant".
        finish(Number.isFinite(d) && d > 0 ? d : null);
      };
      el.onerror = () => finish(null);
      el.src = url;
    });
  } finally {
    el.removeAttribute("src");
    URL.revokeObjectURL(url);
  }
}

/**
 * Split a picked/dropped/pasted batch into the three upload lanes. Async only
 * because audio routing reads real duration; `opts.probeDurationSec` is
 * injectable so this still unit-tests without a DOM (same stance as the
 * reconciliation helpers above).
 *
 * - `video/*` → `media` when `canRouteMedia`. Never probed: video is a
 *   recording regardless of length, and the inline lane cannot take it anyway.
 * - `audio/*` at or over `RECORDING_AUDIO_MIN_DURATION_SEC` → `media` when
 *   `canRouteMedia`, falling back to `RECORDING_AUDIO_MIN_BYTES` when the
 *   duration is unreadable. This lane bypasses `maxBytes`: the recording flow
 *   uploads DIRECT to GCS, so a meeting far past the 20 MB cache cap is exactly
 *   what it exists for.
 * - `video/*` with no `canRouteMedia` → `rejected` as `video_unsupported` (the
 *   cache route's mime allowlist excludes video anyway).
 * - a short `audio/*` note, and everything else, under `maxBytes` → `attach`
 *   (the unchanged inline POST path).
 * - anything else over `maxBytes` → `rejected` as `too_large`.
 */
export async function partitionUpload(
  files: readonly File[],
  opts: {
    maxBytes: number;
    canRouteMedia: boolean;
    probeDurationSec?: (file: File) => Promise<number | null>;
  },
): Promise<PartitionedUpload> {
  const probe = opts.probeDurationSec ?? probeAudioDurationSec;
  const attach: File[] = [];
  const media: File[] = [];
  const rejected: PartitionedUpload["rejected"] = [];
  for (const file of files) {
    const isVideo = file.type.startsWith("video/");
    let isRecordingAudio = false;
    // Probe only when the answer can change the outcome: no routing host means
    // audio takes the inline path no matter how long it is.
    if (!isVideo && file.type.startsWith("audio/") && opts.canRouteMedia) {
      const durationSec = await probe(file);
      isRecordingAudio =
        durationSec === null
          ? file.size >= RECORDING_AUDIO_MIN_BYTES
          : durationSec >= RECORDING_AUDIO_MIN_DURATION_SEC;
    }
    if ((isVideo || isRecordingAudio) && opts.canRouteMedia) {
      media.push(file);
    } else if (isVideo) {
      rejected.push({ file, reason: "video_unsupported" });
    } else if (file.size > opts.maxBytes) {
      rejected.push({ file, reason: "too_large" });
    } else {
      attach.push(file);
    }
  }
  return { attach, media, rejected };
}

/**
 * The image files carried by a clipboard paste — but ONLY when the paste has
 * no plain-text payload. This is the standard "paste a screenshot / copied
 * image → attach" gate: a bare image paste (a screenshot on the clipboard, or
 * "Copy image" from a browser / preview) carries no `text/plain`, so its image
 * files attach; pasting rich text from Word / Excel / a web page drags a
 * rendered image along *next to* the real `text/plain`, so we leave it to the
 * textarea and paste it as text instead of hijacking it into an attachment.
 * Non-image files are ignored — chat paste is for pictures; other file types
 * still go through the paperclip or drag-drop. The host feeds the result to
 * `upload()`, which stages the same chip a picker/drop would.
 */
export function imageFilesFromClipboard(
  clipboard:
    | { files?: ArrayLike<File> | null; getData: (type: string) => string }
    | null
    | undefined,
): File[] {
  if (!clipboard) return [];
  if (clipboard.getData("text/plain").trim().length > 0) return [];
  return Array.from(clipboard.files ?? []).filter((f) => f.type.startsWith("image/"));
}

/**
 * @param getSessionId Optional accessor for the session the upload should be
 *   cached against (e.g. a comment thread's `sessionId`). Read lazily on each
 *   upload so a session adopted mid-conversation is picked up. The `fileId`
 *   itself is session-agnostic on the read path, so this is best-effort.
 * @param opts.maxBytes Reject non-video files over this size before POSTing
 *   (default {@link MAX_ATTACHMENT_BYTES}). Guards against the opaque Cloud Run
 *   413 / multer 500.
 * @param opts.onRouteMedia When set, `video/*` and recording-sized `audio/*`
 *   files are diverted here (the recordings pipeline) instead of the cache
 *   upload, and no ordinary-file chip is staged for them. The callback may be
 *   async; `upload()` waits until the host has staged its recording chips.
 *   When absent, video is rejected as unsupported-here and audio always takes
 *   the inline path.
 */
export function useFileAttachments(
  getSessionId?: () => string | undefined,
  opts?: {
    maxBytes?: number;
    /** A Chat upload must never retry under a different browser account. */
    uploadOwner?: { workspaceId: string; viewerId: string | null };
    /** Stable through adoption, replaced on a new recipient, context or model. */
    uploadDestination?: object;
    onRouteMedia?: (files: File[], current: () => boolean) => void | Promise<void>;
    /** Snapshot the fresh pane's routing and adoption callback for this upload. */
    getUploadContext?: () => {
      fields: Record<string, string>;
      onSessionReady: (sessionId: string) => void;
    } | undefined;
    /**
     * The conversation tray to read and write (null or absent: a tray local
     * to this component). Session adoption (`onSessionReady`) only runs while
     * this hook is mounted, so a late upload never routes the user.
     */
    tray?: AttachmentTray | null;
  },
): FileAttachmentsApi {
  const t = useT();
  const localTray = React.useRef<AttachmentTray | null>(null);
  const tray = opts?.tray ?? (localTray.current ??= createAttachmentTray());
  const attachments = React.useSyncExternalStore(tray.subscribe, tray.getSnapshot, tray.getSnapshot);
  const trayRef = React.useRef(tray);
  trayRef.current = tray;
  const mounted = React.useRef(false);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // A component-local tray dies with the component: drop late results.
      if (localTray.current) localTray.current.generation += 1;
    };
  }, []);

  // Keep accessors/config in refs so `upload` stays referentially stable.
  const sessionIdRef = React.useRef(getSessionId);
  sessionIdRef.current = getSessionId;
  const optsRef = React.useRef(opts);
  optsRef.current = opts;
  const rejectCopyRef = React.useRef(t.attachments);
  rejectCopyRef.current = t.attachments;

  const upload = React.useCallback(async (fileList: FileList | File[]) => {
    const all = Array.from(fileList);
    if (all.length === 0) return;
    // The tray this upload belongs to, even if the host binds another later.
    const target = trayRef.current;
    const startedGeneration = target.generation;
    const destination = optsRef.current?.uploadDestination;
    const owner = optsRef.current?.uploadOwner;
    const authority = owner && currentOfflineWriteAuthority(owner.workspaceId);
    if (owner && (!authority || authority.viewerId !== owner.viewerId)) return;

    const { attach, media, rejected } = await partitionUpload(all, {
      maxBytes: optsRef.current?.maxBytes ?? MAX_ATTACHMENT_BYTES,
      canRouteMedia: !!optsRef.current?.onRouteMedia,
    });

    // Divert recording-sized media to the host. The host owns the staged
    // recording chips; wait for it so Send cannot race ahead of the returned
    // recording ids.
    // Partitioning and staging both yield. Never use a different pane's media
    // callback or upload context for the original selection.
    const stillHere = () => mounted.current && startedGeneration === target.generation && trayRef.current === target &&
      optsRef.current?.uploadDestination === destination &&
      (!authority || sameOfflineWriteAuthority(authority, currentOfflineWriteAuthority(authority.workspaceId)));
    if (!stillHere()) return;
    if (media.length > 0) await optsRef.current?.onRouteMedia?.(media, stillHere);
    if (!stillHere()) return;

    // Guard: rejected files never POST; they surface as clear error chips so the
    // user gets a message instead of an opaque 413 / silent failure.
    if (rejected.length > 0) {
      const copy = rejectCopyRef.current;
      const rejectedChips: Attachment[] = rejected.map(({ file, reason }) => ({
        localId: crypto.randomUUID(),
        fileName: file.name,
        mimeType: file.type || "application/octet-stream",
        sizeBytes: file.size,
        status: "error" as const,
        error: reason === "too_large" ? copy.tooLarge : copy.videoUnsupported,
      }));
      target.update((prev) => [...prev, ...rejectedChips]);
    }

    if (attach.length === 0) return;

    const files = attach;
    const staged: Attachment[] = files.map((f) => ({
      localId: crypto.randomUUID(),
      fileName: f.name,
      mimeType: f.type || "application/octet-stream",
      sizeBytes: f.size,
      previewUrl:
        f.type.startsWith("image/") || f.type === "application/pdf"
          ? URL.createObjectURL(f)
          : undefined,
      status: "uploading" as const,
    }));
    for (const chip of staged) target.pending.add(chip.localId);
    target.update((prev) => [...prev, ...staged]);

    const formData = new FormData();
    for (const f of files) formData.append("files", f);
    const sid = sessionIdRef.current?.();
    if (sid) formData.append("sessionId", sid);

    try {
      const context = optsRef.current?.getUploadContext?.();
      for (const [key, value] of Object.entries(context?.fields ?? {})) {
        formData.set(key, value);
      }
      // Don't set Content-Type — the browser adds the multipart boundary.
      const pinned = authority ? await pinOfflineWriteSession(authority) : null;
      if (pinned && (!stillHere() || !staged.some(chip => target.pending.has(chip.localId)))) {
        throw new Error(rejectCopyRef.current.uploadFailed);
      }
      const init = { method: "POST", body: formData };
      const res = pinned ? await pinned.request("/api/files/upload", { ...init, signal: AbortSignal.timeout(120_000) })
        : await authFetch(`${API_URL}/api/files/upload`, init);
      if (!res.ok) {
        const failure = await res.json().catch(() => null);
        throw new Error(failure?.code === "personal_chat_access_denied" ? failure.code : rejectCopyRef.current.uploadFailed);
      }
      const data = (await res.json()) as UploadResponse;
      pinned?.assertCurrent();
      if (pinned && ((sid && data.sessionId !== sid) || (context && !data.sessionId))) throw new Error(rejectCopyRef.current.uploadFailed);
      // An old upload must not adopt its session into a different pane.
      if (startedGeneration !== target.generation ||
          !staged.some((chip) => target.pending.has(chip.localId))) return;
      const changedDestination = () => destination && trayRef.current === target && optsRef.current?.uploadDestination !== destination;
      if (changedDestination() || !Array.isArray(data.files) || data.files.length !== staged.length) {
        throw new Error(rejectCopyRef.current.uploadFailed);
      }
      if (data.sessionId && stillHere()) context?.onSessionReady(data.sessionId);

      // Pre-flight confirm for a big PDF. Reading one is credit-incurring and
      // long-running, so the user is asked BEFORE the turn spends anything —
      // the probe that decided this (a page count) is free. Declining removes
      // the chip, so the document is never sent and never distilled.
      // See docs/architecture/engine/preflight-confirmation.md.
      const copy = rejectCopyRef.current;
      for (const [i, f] of data.files.entries()) {
        if (!f.needsReadConfirm || !f.id) continue;
        const chip = staged[i];
        if (!chip || !target.pending.has(chip.localId)) continue;
        if (!stillHere()) throw new Error(copy.uploadFailed);
        const ok = await confirmDialog({
          title: copy.readPdfTitle,
          description: copy.readPdfBody
            .replace("{fileName}", chip?.fileName ?? "")
            .replace("{pages}", String(f.pdfPageCount ?? 0)),
          confirmLabel: copy.readPdfConfirm,
          cancelLabel: copy.readPdfCancel,
        });
        if (!ok) {
          target.update((prev) => prev.filter((a) => a.localId !== chip.localId));
        }
      }
      // No chip is sendable until the user has answered the paid-read prompt.
      pinned?.assertCurrent();
      if (startedGeneration !== target.generation) return;
      if (changedDestination()) throw new Error(copy.uploadFailed);
      const stagedIds = new Set(staged.map((s) => s.localId));
      target.update((prev) => applyUploadResult(prev, stagedIds, data.files));
    } catch (err) {
      if (startedGeneration !== target.generation) return;
      const stagedIds = new Set(staged.map((s) => s.localId));
      target.update((prev) => markStagedError(prev, stagedIds, (err as Error).message));
    } finally {
      for (const chip of staged) target.pending.delete(chip.localId);
    }
  }, []);

  // Bound to this render's tray, so a callback captured by a send (detach on
  // acceptance) empties the tray the send came from.
  const remove = React.useCallback((localId: string) => {
    tray.pending.delete(localId);
    tray.update((prev) => {
      const removed = prev.find((a) => a.localId === localId);
      if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
      return prev.filter((a) => a.localId !== localId);
    });
  }, [tray]);

  const clear = React.useCallback(() => {
    tray.generation += 1;
    tray.pending.clear();
    tray.update((prev) => {
      for (const a of prev) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
      return prev.length === 0 ? prev : [];
    });
  }, [tray]);

  const detach = React.useCallback(() => {
    tray.generation += 1;
    tray.pending.clear();
    tray.update((prev) => {
      // Keep the handed-off (ready) chips' object URLs alive — the sent message
      // now owns them. Revoke only the chips being dropped (uploading/errored).
      for (const url of previewUrlsToRevokeOnDetach(prev)) {
        URL.revokeObjectURL(url);
      }
      return prev.length === 0 ? prev : [];
    });
  }, [tray]);

  const fileIds = React.useCallback(() => readyFileIds(attachments), [attachments]);

  const uploading = attachments.some((a) => a.status === "uploading");
  const hasReady = attachments.some((a) => a.status === "done" && !!a.fileId);

  const restore = React.useCallback((saved: Attachment[], into?: AttachmentTray | null) => {
    const destination = into ?? tray;
    destination.generation += 1;
    destination.pending.clear();
    destination.update(() => saved.filter(chip => chip.status === "done" && !!chip.fileId)
      .map(({ previewUrl: _preview, ...chip }) => chip));
  }, [tray]);

  return { tray, attachments, uploading, hasReady, fileIds, upload, remove, clear, detach, restore };
}

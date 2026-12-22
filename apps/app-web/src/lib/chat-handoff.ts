/**
 * One-shot handoff from a launcher composer into a fresh Personal
 * conversation in the Chat operator app. Two launchers use it: the Home
 * briefing composer and the Pages landing ("What do you want to see?"),
 * which answers in Chat rather than building into a page. The landing also
 * carries its research toggle and staged attachments; the model tier needs
 * no field because every chat surface shares one persisted tier key.
 *
 * The prompt must not ride in the URL: it can be long, private, and should not
 * remain in browser history. sessionStorage keeps the payload inside this tab
 * and survives a full-page transition; the in-memory map keeps ordinary SPA
 * navigation working when storage is unavailable. The Chat app consumes the
 * payload once, validates the assistant against its freshly-loaded roster,
 * then either sends or preserves the text as an editable draft.
 *
 * [COMP:app-web/chat-handoff]
 */

import { currentOfflineWriteAuthority } from "./offline/application-write-authority";

export const CHAT_HANDOFF_EVENT = "sidan:chat-handoff";

export type PendingChatHandoff = {
  requestId?: string;
  contextProjectId?: string;
  draftOnly?: boolean;
  workspaceId: string;
  assistantId: string;
  /** May be empty when the turn carries attachments. */
  text: string;
  /** Run the first turn in research mode (the landing's toggle). */
  researchMode?: boolean;
  /** Ready attachment ids staged on the launcher, in chip order. */
  fileIds?: string[];
  /** Recording ids staged without processing on the launcher. */
  attachedRecordingIds?: string[];
  ts: number;
};

function stringIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((id): id is string => typeof id === "string" && !!id);
}

export const CHAT_HANDOFF_TTL_MS = 3 * 60 * 1000;

const inMemory = new Map<string, PendingChatHandoff>();

/** Never consume a legacy workspace-only prompt: its author is unknown. */
export function chatHandoffScope(workspaceId: string): string | null {
  const owner = currentOfflineWriteAuthority(workspaceId);
  if (!owner) return null;
  return `sidan:chat-handoff:${[owner.apiOrigin, owner.viewerId, workspaceId].map(encodeURIComponent).join(":")}`;
}
if (typeof window !== "undefined") window.addEventListener("brian:local-data-cleared", () => {
  inMemory.clear();
  try {
    const storage = store();
    if (storage) for (const key of Object.keys(storage)) {
      if (key.startsWith("sidan:chat-handoff:")) storage.removeItem(key);
    }
  } catch { /* Storage may be unavailable in private browsing. */ }
});

function store(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function parsePendingChatHandoff(
  raw: string | null,
): PendingChatHandoff | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const value = parsed as Record<string, unknown>;
  if (
    typeof value.workspaceId !== "string" ||
    !value.workspaceId ||
    typeof value.assistantId !== "string" ||
    !value.assistantId ||
    typeof value.text !== "string" ||
    typeof value.ts !== "number"
  ) {
    return null;
  }
  const fileIds = stringIds(value.fileIds);
  const attachedRecordingIds = stringIds(value.attachedRecordingIds);
  const text = value.text.trim();
  if (!text && value.draftOnly !== true && fileIds.length === 0 && attachedRecordingIds.length === 0) {
    return null;
  }
  return {
    ...(typeof value.requestId === "string" && value.requestId ? { requestId: value.requestId } : {}),
    ...(typeof value.contextProjectId === "string" && value.contextProjectId ? {contextProjectId: value.contextProjectId} : {}),
    ...(value.draftOnly === true ? {draftOnly: true} : {}),
    workspaceId: value.workspaceId,
    assistantId: value.assistantId,
    text,
    ...(value.researchMode === true ? { researchMode: true } : {}),
    ...(fileIds.length > 0 ? { fileIds } : {}),
    ...(attachedRecordingIds.length > 0 ? { attachedRecordingIds } : {}),
    ts: value.ts,
  };
}

export function isPendingChatHandoffFresh(
  handoff: PendingChatHandoff | null,
  workspaceId: string,
  nowMs: number,
): boolean {
  if (!handoff || handoff.workspaceId !== workspaceId) return false;
  const age = nowMs - handoff.ts;
  return age >= 0 && age < CHAT_HANDOFF_TTL_MS;
}

export function stashChatHandoff(handoff: PendingChatHandoff): string | null {
  const normalized = parsePendingChatHandoff(JSON.stringify({ ...handoff, requestId: handoff.requestId ?? crypto.randomUUID() }));
  if (!normalized) return null;
  const key = chatHandoffScope(normalized.workspaceId);
  if (!key) return null;
  inMemory.set(key, normalized);
  try {
    store()?.setItem(
      key,
      JSON.stringify(normalized),
    );
  } catch {
    // The in-memory copy still covers same-SPA navigation.
  }
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(CHAT_HANDOFF_EVENT, {
    detail: { workspaceId: normalized.workspaceId, requestId: normalized.requestId },
  }));
  return normalized.requestId!;
}

/** Read and remove this workspace's payload. Every outcome is single-consume. */
export function takeChatHandoff(
  workspaceId: string,
  nowMs: number,
): PendingChatHandoff | null {
  const key = chatHandoffScope(workspaceId);
  if (!key) return null;
  const memory = inMemory.get(key) ?? null;
  inMemory.delete(key);

  let raw: string | null = null;
  const s = store();
  try {
    raw = s?.getItem(key) ?? null;
  } catch {
    raw = null;
  }
  try {
    s?.removeItem(key);
  } catch {
    // Already consumed from memory; there is nothing else to do.
  }

  const candidate = memory ?? parsePendingChatHandoff(raw);
  return isPendingChatHandoffFresh(candidate, workspaceId, nowMs)
    ? candidate
    : null;
}

/** Explicit Personal + assistant params bypass remembered Chat-app location. */
export function personalChatHandoffPath(
  workspaceId: string,
  assistantId: string,
  requestId?: string,
): string {
  const params = new URLSearchParams({ v: "personal", assistant: assistantId });
  if (requestId) params.set("handoff", requestId);
  return `/w/${encodeURIComponent(workspaceId)}/chat?${params.toString()}`;
}

export type ChatHandoffAction = "wait" | "send" | "prefill" | "drop";

/**
 * Resolve the safe client action without trusting the Home surface's roster.
 * A removed/cross-workspace assistant preserves the text but never falls back
 * to a different interlocutor.
 */
export function resolveChatHandoffAction(args: {
  handoff: PendingChatHandoff | null;
  assistantsLoaded: boolean;
  assistantIds: readonly string[];
  activeAssistantId: string | null;
  activeSessionId: string | null;
  view: "personal" | "workspace";
}): ChatHandoffAction {
  const {
    handoff,
    assistantsLoaded,
    assistantIds,
    activeAssistantId,
    activeSessionId,
    view,
  } = args;
  if (!handoff) return "drop";
  if (activeSessionId || view !== "personal") return "drop";
  if (!assistantsLoaded) return "wait";
  if (!assistantIds.includes(handoff.assistantId)) return "prefill";
  return activeAssistantId === handoff.assistantId ? "send" : "wait";
}

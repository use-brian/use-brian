"use client";

import { useCallback, useEffect, useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { authFetch } from "@/lib/auth-fetch";
import { useT } from "@/lib/i18n/client";
import { publicRuntimeConfig } from "@/lib/runtime-public-config";
import { SurfaceCacheEvictionError, useCachedResource } from "@/lib/surface-cache";
import { teamsArchiveCacheKey } from "@/lib/surface-prefetch";
import { WORKSPACE_IDENTITY_REFRESH_EVENT } from "@/lib/workspace-identity-events";

type Chat = { id: string; label: string };
type Selection = { chatId: string; label: string; lastError?: string | null; status: "pending" | "syncing" | "current" | "error" };
type Page = { chats: Chat[]; nextCursor?: string | null };
type Choices = { selections: Selection[] };
type Props = { workspaceId: string; instanceId: string; onReconnect?: () => void };
type Copy = ReturnType<typeof useT>["settings"]["connectors"]["msgraph"];
const buttonClass = "min-h-11 md:min-h-8 shrink-0 rounded-md border border-border px-3 text-xs font-medium hover:bg-muted disabled:opacity-50";
const api = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";

class ArchiveRequestError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

async function responseError(response: Response) {
  const data = await response.json().catch(() => ({}));
  return new ArchiveRequestError(response.status, typeof data.error === "string" ? data.error : "");
}

async function read<T>(url: string): Promise<T> {
  const response = await authFetch(url);
  if (!response.ok) {
    const error = await responseError(response);
    if ([401, 403, 404, 409].includes(response.status)) throw new SurfaceCacheEvictionError(error);
    throw error;
  }
  return response.json();
}

function syncErrorLabel(code: string | null | undefined, copy: Copy) {
  switch (code) {
    case "delivery_failed": return copy.deliveryFailed;
    case "teams_access_required": return copy.reconnect;
    case "sync_retry": return copy.retrySync;
    case "message_store_upgrade_required": return copy.upgradeStore;
    default: return null;
  }
}

function errorLabel(error: unknown, copy: Copy, fallback = copy.loadFailure) {
  const cause = error instanceof SurfaceCacheEvictionError ? error.cause : error;
  if (cause instanceof ArchiveRequestError) {
    if (cause.code === "archive_binding_conflict") return copy.conflict;
    if (cause.code === "message_store_unavailable") return copy.storeUnavailable;
    if (cause.code === "teams_reconnect_required" || cause.status === 401) return copy.reconnect;
  }
  return fallback;
}

export function TeamsArchivePicker(props: Props) {
  const [open, setOpen] = useState(false);
  const copy = useT().settings.connectors.msgraph;
  return <section className="space-y-3">
    <button type="button" aria-expanded={open} className={buttonClass} onClick={() => setOpen(!open)}>{copy.archiveTitle}</button>
    {open && <ArchiveControls {...props} copy={copy} />}
  </section>;
}

function ArchiveControls({ workspaceId, instanceId, onReconnect, copy }: Props & { copy: Copy }) {
  const [includeHistory, setIncludeHistory] = useState(true);
  const [pages, setPages] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const base = `${api}/api/msgraph-archive/${encodeURIComponent(instanceId)}`;
  const query = new URLSearchParams({ workspaceId });
  const selectionsUrl = `${base}/selections?${query}`;
  const cursor = pages.at(-1);
  if (cursor) query.set("cursor", cursor);
  const key = teamsArchiveCacheKey(workspaceId, instanceId);
  const selections = useCachedResource<Choices>(key + ":selections", () => read(selectionsUrl));
  const chats = useCachedResource<Page>(key + ":chats:" + (cursor ?? ""), () => read(`${base}/chats?${query}`));
  const refresh = useCallback(() => {
    void selections.refresh();
    void chats.refresh();
  }, [selections.refresh, chats.refresh]);

  useEffect(() => {
    const tick = window.setInterval(() => { if (!document.hidden) void selections.refresh(); }, 30_000);
    window.addEventListener("online", refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener(WORKSPACE_IDENTITY_REFRESH_EVENT, refresh);
    return () => {
      window.clearInterval(tick);
      window.removeEventListener("online", refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener(WORKSPACE_IDENTITY_REFRESH_EVENT, refresh);
    };
  }, [refresh, selections.refresh]);

  async function save(chatId: string, label: string, add: boolean) {
    setSaving(true);
    setSaveError(null);
    try {
      const response = await authFetch(selectionsUrl, {
        method: add ? "PUT" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(add ? { chatId, label, includeHistory } : { chatId }),
      });
      if (!response.ok) throw await responseError(response);
    } catch (error) {
      setSaveError(error);
    } finally {
      await selections.refresh();
      setSaving(false);
    }
  }

  const selected = selections.data?.selections;
  const selectedIds = new Set(selected?.map(row => row.chatId));
  const available = chats.data?.chats.filter(chat => !selectedIds.has(chat.id));
  const fault = selections.error ?? chats.error;
  const reconnect = (fault && errorLabel(fault, copy) === copy.reconnect)
    || (saveError && errorLabel(saveError, copy) === copy.reconnect)
    || selected?.some(row => row.lastError === "teams_access_required");
  const action = (id: string, label: string, add: boolean) => {
    const text = add ? copy.startArchive : copy.stopArchive;
    return <button type="button" className={buttonClass} disabled={saving || !selected || !!selections.error}
      aria-label={`${text} (${label})`} onClick={() => void save(id, label, add)}>{text}</button>;
  };

  return <div className="min-w-0 space-y-3 rounded-lg border border-border p-3 text-sm">
    {fault != null && <p role="alert">{errorLabel(fault, copy)}</p>}
    {saveError != null && <p role="alert">{errorLabel(saveError, copy, copy.saveFailure)}</p>}
    {!!reconnect && onReconnect && <button type="button" className={buttonClass} onClick={onReconnect}>{copy.continueMicrosoft}</button>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium">{copy.selectedChats}</h3>
      <button type="button" className={buttonClass} onClick={() => { setSaveError(null); refresh(); }}>{copy.refreshArchive}</button>
    </div>
    {selections.loading && <div aria-busy="true" className="h-8 animate-pulse rounded bg-muted" />}
    {selected?.length === 0 && <p className="text-muted-foreground">{copy.noSelections}</p>}
    <ul>{selected?.map(row => <li key={row.chatId} className="flex items-center justify-between gap-2 border-b border-border py-1">
      <div className="min-w-0"><span className="break-words">{row.label}</span>
        <div className="text-xs text-muted-foreground">{copy[row.status]}</div>
        {row.lastError && <p className="break-words text-xs">{syncErrorLabel(row.lastError, copy)}</p>}
      </div>
      {action(row.chatId, row.label, false)}
    </li>)}</ul>
    <h3 className="font-medium">{copy.availableChats}</h3>
    <label className="flex min-h-11 md:min-h-8 items-center gap-2 text-sm">
      <Checkbox checked={includeHistory} onCheckedChange={setIncludeHistory} />{copy.includeHistory}
    </label>
    {chats.loading && <div aria-busy="true" className="h-8 animate-pulse rounded bg-muted" />}
    {available?.length === 0 && <p className="text-muted-foreground">{copy.noChats}</p>}
    <ul>{available?.map(chat => <li key={chat.id} className="flex items-center justify-between gap-2 border-b border-border py-1">
      <span className="min-w-0 break-words">{chat.label}</span>{action(chat.id, chat.label, true)}
    </li>)}</ul>
    <div className="flex flex-wrap gap-2">
      {cursor && <button type="button" className={buttonClass} onClick={() => setPages(pages.slice(0, -1))}>{copy.previousPage}</button>}
      {chats.data?.nextCursor && <button type="button" className={buttonClass}
        onClick={() => setPages([...pages, chats.data!.nextCursor!])}>{copy.nextPage}</button>}
    </div>
  </div>;
}

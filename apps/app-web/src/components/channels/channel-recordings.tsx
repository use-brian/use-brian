"use client";

/** [COMP:app-web/channel-recordings] Owner-controlled recording destinations for each conversation. */
import { useState } from "react";
import Link from "next/link";
import { ChevronDown, NotebookPen } from "lucide-react";
import { useT, format } from "@/lib/i18n/client";
import { useCachedResource } from "@/lib/surface-cache";
import { surfaceDataKey, channelRecordingsCacheKey } from "@/lib/surface-prefetch";
import { getChannelRecordings, updateChannelRecording, type ChannelRecording } from "@/lib/api/channels";
import { listContextProjects, type ContextProject } from "@/lib/api/context-scopes";
import { dispatchChatSessionsRefresh } from "@/lib/chat-session-events";
import { Button } from "@/components/ui/button";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { Skeleton } from "@/components/skeleton";

export function ChannelRecordingsPanel({ workspaceId, channelId }: { workspaceId: string; channelId: string }) {
  const t = useT().channelRecordings;
  const [open, setOpen] = useState(false);
  const state = useCachedResource(open ? channelRecordingsCacheKey(workspaceId, channelId) : null,
    () => getChannelRecordings(workspaceId, channelId));
  const rows = state.data?.ownership === "mine" ? state.data.recordings : [];
  const projects = useCachedResource(open && rows.length > 0 ? surfaceDataKey("projects", workspaceId) : null,
    () => listContextProjects(workspaceId, true));

  return <section className="space-y-3 border-t border-border pt-1">
    <button type="button" aria-expanded={open} className="flex min-h-11 w-full items-center gap-2 rounded-md py-2 text-start text-sm font-medium md:min-h-8 [@media(pointer:coarse)]:min-h-11" onClick={() => setOpen(!open)}>
      <NotebookPen className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      {t.title}
      <ChevronDown aria-hidden className={"ms-auto size-4 shrink-0" + (open ? " rotate-180" : "")} />
    </button>
    {open && <>
      {state.loading && <Skeleton className="h-11 w-full" />}
      {state.error && <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="text-sm text-destructive">{t.loadFailed}</p>
        <Button variant="outline" className="max-md:min-h-11" disabled={state.revalidating} onClick={() => void state.refresh()}>{t.retry}</Button>
      </div>}
      {state.data && rows.length === 0 && <p className="text-sm text-muted-foreground">
        {state.data.ownership === "mine" ? t.empty : t.unavailable}
      </p>}
      {rows.map(row => <RecordingRow key={`${row.id}:${row.revision}`} row={row} projects={projects.data ?? []}
        workspaceId={workspaceId} channelId={channelId} refresh={state.refresh} />)}
    </>}
  </section>;
}

function RecordingRow({ row, projects, workspaceId, channelId, refresh }: {
  row: ChannelRecording; projects: ContextProject[]; workspaceId: string; channelId: string; refresh: () => Promise<unknown>;
}) {
  const t = useT().channelRecordings;
  const [destination, setDestination] = useState(row.destination === "personal" ? "personal" : row.projectId ?? "general");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const items = [{ value: "personal", label: t.personal }, { value: "general", label: t.general },
    ...projects.filter(p => p.status === "active" && p.shared?.status === "active" && (p.shared.myRole === "owner" || p.shared.myRole === "participant"))
      .map(p => ({ value: p.id, label: p.name }))];
  async function save(enabled: boolean) {
    const label = items.find(item => item.value === destination)?.label;
    if (enabled && !label) { setFailed(true); return; }
    if (!await confirmDialog({ title: enabled ? t.save : t.stop,
      description: format(t.preview, { conversation: row.conversationId, destination: enabled && label ? label : t.stopped }),
      confirmLabel: enabled ? t.save : t.stop })) return;
    setBusy(true); setFailed(false);
    try {
      await updateChannelRecording(workspaceId, channelId, row, { enabled,
        destination: !enabled ? row.destination : destination === "personal" ? "personal" : "workspace",
        projectId: !enabled ? row.projectId : destination === "personal" || destination === "general" ? null : destination });
      await refresh(); dispatchChatSessionsRefresh(workspaceId);
    } catch { setFailed(true); } finally { setBusy(false); }
  }
  return <div className="space-y-2 border-t pt-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="break-all text-sm font-medium">{row.conversationId}</p>
      <span className="text-xs text-muted-foreground">{row.enabled ? t.recording : t.stopped}</span>
    </div>
    {row.sessionId && <Link className="inline-flex min-h-8 max-md:min-h-11 items-center text-sm underline" href={`/w/${workspaceId}/chat?s=${row.sessionId}${row.destination === "workspace" ? "&v=workspace" : ""}`}>{t.open}</Link>}
    <SearchableSelect className="max-md:min-h-11" aria-label={t.destination} value={destination} onValueChange={setDestination} items={items} disabled={busy}
      placeholder={t.destination} searchPlaceholder={t.search} emptyMessage={t.noProjects} />
    <div className="flex flex-wrap gap-2">
      <Button className="max-md:min-h-11" disabled={busy} onClick={() => void save(true)}>{t.save}</Button>
      {row.enabled && <Button className="max-md:min-h-11" variant="outline" disabled={busy} onClick={() => void save(false)}>{t.stop}</Button>}
    </div>
    {failed && <p role="alert" className="text-sm text-destructive">{t.failed}</p>}
  </div>;
}

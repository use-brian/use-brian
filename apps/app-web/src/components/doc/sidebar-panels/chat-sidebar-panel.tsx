"use client";

/**
 * Chat surface sidebar panel — swapped into the persistent left sidebar while
 * the Chat operator surface is active. This IS the session rail: the
 * Personal + Workspace lists, and the rename / delete row actions — the
 * surface itself is transcript + composer only, so the app reads like every
 * other operator surface (list in the sidebar, work in the body) instead of
 * carrying a second private rail.
 * Search is owned by the shared contextual header and its Conversations filter.
 *
 * The rail FOLLOWS the surface's Personal/Workspace toggle (`?v=` — the same
 * URL state, so the two can never disagree): Personal shows "Chats" + the
 * collapsed ambient section, Workspace shows the shared list, and the
 * new-chat row swaps between the personal link and the explicit
 * shared-session create.
 *
 * "Chats" groups personal web sessions by Project and non-web sessions by
 * source channel under a collapsed-by-default Channels section. The dock's
 * rolling ambient web threads — which every dock exchange bumps to the top of an unsplit list — sit in the collapsed
 * "Other conversations" section: demoted, never hidden, so the unified-history
 * promise (any thread readable and continuable here) survives.
 *
 * Rows deep-link with `?s=<sessionId>` (+ `?v=workspace` for shared threads),
 * the same URL state the surface reads, so the two never need a private bus
 * to agree on which thread is open.
 *
 * Reads the SAME cached lists the surface reads (`useChatSessionsData`,
 * `lib/chat-surface-data.ts`: `chat-roster:` / `chat-sessions:` /
 * `chat-shared:` in the surface cache, mirrored to IndexedDB), so re-entering
 * Chat paints the last-known rail on the first frame and revalidates behind
 * it (instant-navigation contract N1). The panel carries no refetch listener:
 * the spine's `session` primitive and the same-tab
 * `CHAT_SESSIONS_REFRESH_EVENT` (a turn settling with an auto-title, a fresh
 * session adopted mid-turn, a shared chat started) mark the keys stale
 * through the hook, and this panel's own rename / delete patch the cached
 * rows optimistically before dispatching the same signal. The one cold state
 * (nothing cached anywhere) paints skeleton rows, never "Loading".
 *
 * Spec: docs/architecture/features/chat-app.md → "Sidebar panel".
 * [COMP:app-web/sidebar-panel-chat]
 */

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import Link from "next/link";
import { PreviewCard } from "@base-ui/react/preview-card";
import { useAppPopupBoundary } from "@/lib/app-viewport";
import { chatHandoffScope, stashChatHandoff, personalChatHandoffPath } from "@/lib/chat-handoff";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Archive, Brain, ChevronRight, Folder, FolderOpen, LoaderCircle, MessageSquare, MoreHorizontal, Pencil, RefreshCw, SquarePen, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { useT, format } from "@/lib/i18n/client";
import { Skeleton } from "@/components/skeleton";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { promptDialog } from "@/components/ui/prompt-dialog";
import { Tooltip } from "@/components/ui/tooltip";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import styles from "./chat-sidebar-panel.module.css";
import { ConnectorIcon } from "@/components/connectors/connector-icon";
import {
  CHAT_SESSION_ACTIVITY_EVENT,
  dispatchChatSessionsRefresh,
  type ChatSessionActivityDetail,
} from "@/lib/chat-session-events";
import {
  createWorkspaceSession,
  deleteSession,
  setRoomCapture,
  renameSessionTitle,
  readChatTurnStatus,
  type DocSession,
  type WorkspaceSession,
} from "@/lib/api/sessions";
import {
  patchPersonalChatSessions,
  patchSharedChatSessions,
  cacheCreatedChatSession,
  useChatSessionsData,
  warmChatTranscript,
  useProjectChatSessionsData,
  setChatSessionArchived,
} from "@/lib/chat-surface-data";
import { listWorkspaceAssistants } from "@/lib/api/views";
import { pickPrimaryAssistant } from "@/lib/primary-assistant";
import { listContextProjects, type ContextProject } from "@/lib/api/context-scopes";
import { mutateSurfaceCache, useCachedResource } from "@/lib/surface-cache";
import { chatArchivedSessionsCacheKey, chatSessionsCacheKey, chatSharedSessionsCacheKey, surfaceDataKey } from "@/lib/surface-prefetch";
import { isRoomUnread } from "@/lib/chat-seen";
import { navigateChatLocation } from "@/lib/chat-location";
import { requestSidebarClose } from "@/lib/sidebar-close";
import { needsChatActivityPoll, useObservedChatSessions } from "@/lib/chat-stream-observation";

/** Compact single-line rows, with a 44px phone target (M3) and room for the row menu. */
const rowCls = (active: boolean) =>
  cn(
    "flex min-h-11 w-full items-center rounded-[10px] px-2.5 py-1 text-left text-sm transition-colors md:min-h-8 md:py-0.5",
    active
      ? "bg-[#ebedef] text-sidebar-accent-foreground dark:bg-sidebar-accent"
      : "text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
  );

/** Measure the visible slot as contextual actions appear or the sidebar resizes. */
function SidebarTitle({ children }: { children: string }) {
  const viewportRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(0);

  useEffect(() => {
    const viewport = viewportRef.current;
    const text = textRef.current;
    if (!viewport || !text) return;
    const measure = () => setOverflow(Math.max(0, text.scrollWidth - viewport.clientWidth));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(text);
    return () => observer.disconnect();
  }, [children]);

  return <span ref={viewportRef} className={styles.titleViewport} data-sidebar-title
    data-overflow={overflow > 0 ? "" : undefined}
    style={{
      "--chat-title-travel": `${-overflow}px`,
      "--chat-title-duration": `${Math.max(2.5, overflow / 28 + 1)}s`,
    } as CSSProperties}>
    <span ref={textRef} className={styles.titleText}>{children}</span>
  </span>;
}

/** Skeletons describe first entry, never a renewal of a list already painted. */
function useInitialRailLoad(key: string | null, hasData: boolean): boolean {
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  useEffect(() => { if (hasData) setLoadedKey(key); }, [key, hasData]);
  return !hasData && loadedKey !== key;
}

/** Cold-cache fallback: rows shaped like the rail's, never a sentence (N4). */
function RailRowsSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div aria-hidden className="flex flex-col gap-0.5">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="flex min-h-11 items-center gap-2 px-2 py-1 md:min-h-8 md:py-0.5">
          <Skeleton className="h-3" style={{ width: `${44 + ((i * 19) % 40)}%` }} />
        </div>
      ))}
    </div>
  );
}

const sectionHeaderCls =
  "px-2.5 pb-2.5 text-sm font-normal text-sidebar-foreground/50";

/** A local display window; selected older chats stay reachable without a long rail. */
function useChatGroupWindow<T extends { id: string }>(key: string, rows: T[], activeSessionId: string | null) {
  const [displayWindow, setDisplayWindow] = useState({ key, count: 5 });
  const count = displayWindow.key === key ? displayWindow.count : 5;
  const visibleRows = rows.slice(0, count);
  const selected = rows.find(row => row.id === activeSessionId);
  if (selected && !visibleRows.some(row => row.id === selected.id)) visibleRows.push(selected);
  return {
    visibleRows,
    hasHidden: rows.length > count,
    showMore: () => setDisplayWindow(current => ({ key, count: Math.min(rows.length, current.key === key ? current.count : 5) + 5 })),
  };
}

const ROOM_ACTIVITY_STATUS_POLL_MS = 3_000;
const ROOM_ACTIVITY_OVERRIDE_GRACE_MS = 10_000;

type RoomActivityOverride = {
  turnId?: string | null;
  working: boolean;
  changedAt: number;
};

export function ChatSidebarPanel({ workspaceId }: { workspaceId: string }) {
  const t = useT().chatApp;
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const activeSessionId = searchParams?.get("s") ?? null;
  /** The surface's Personal/Workspace toggle — the rail FOLLOWS it, showing
   *  one view's chats at a time so the sidebar always matches what the body
   *  says the user is looking at. */
  const view: "personal" | "workspace" =
    searchParams?.get("v") === "workspace" ? "workspace" : "personal";

  // The cached lists, shared with the surface. `null` only when nothing is
  // cached in memory or on disk - the skeleton state.
  const {
    assistants,
    personal: rows,
    shared: sharedRows,
    refreshShared,
    personalError,
    revalidating,
    refresh,
  } = useChatSessionsData(workspaceId);
  const projects = useCachedResource(surfaceDataKey("projects", workspaceId), () => listContextProjects(workspaceId, true));
  const initialPersonalLoad = useInitialRailLoad(chatSessionsCacheKey(workspaceId), rows !== null);
  const initialProjectsLoad = useInitialRailLoad(surfaceDataKey("projects", workspaceId), projects.data !== undefined);
  const personalUnavailable = Boolean(personalError) || (rows === null && !initialPersonalLoad);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [archiving, setArchiving] = useState<string | null>(null);
  // The ambient-thread section's disclosure. Collapsed by default: those
  // threads are reachable, not top-of-mind.
  const [othersOpen, setOthersOpen] = useState(false);
  const [creatingChat, setCreatingChat] = useState(false);
  /** Same-tab fast path for room work. A fresh mount falls back to each
   *  workspace row's persisted `status`, so navigation/re-entry stays
   *  authoritative even when this ephemeral signal was not observed. */
  const [activityBySession, setActivityBySession] = useState<
    Record<string, RoomActivityOverride>
  >({});

  /** Reconcile the immediate same-tab signal with persisted session status
   *  whenever either list (re)paints: personal rows carry `status` too
   *  (chat-parity T4), so a personal chat pulses the same way a room does. A
   *  short grace keeps a just-started turn pulsing while the chat route is
   *  still in preflight and has not flipped the row to `running` yet. */
  useEffect(() => {
    if (!sharedRows && !rows) return;
    const byId = new Map<string, DocSession>(
      [...(rows ?? []), ...(sharedRows ?? [])].map((row) => [row.id, row]),
    );
    const now = Date.now();
    setActivityBySession((current) => {
      let changed = false;
      const next = { ...current };
      for (const [sessionId, override] of Object.entries(current)) {
        const row = byId.get(sessionId);
        const persistedWorking = row?.status === "running";
        if (
          !row && override.working ||
          row && (row.statusReadStartedAt ?? 0) > override.changedAt &&
          (row.turnId && override.turnId && row.turnId !== override.turnId || persistedWorking === override.working ||
            !override.working || now - override.changedAt >= ROOM_ACTIVITY_OVERRIDE_GRACE_MS)
        ) {
          delete next[sessionId];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [sharedRows, rows]);

  useEffect(() => {
    let active = true;
    const revisions = new Map<string, number>();
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<ChatSessionActivityDetail>).detail;
      if (!detail || detail.workspaceId !== workspaceId) return;
      if (detail.turnId != null && !/^[a-f0-9]{64}$/.test(detail.turnId)) return;
      const revision = (revisions.get(detail.sessionId) ?? 0) + 1;
      revisions.set(detail.sessionId, revision);
      const previous = activityBySession[detail.sessionId];
      const row = [...(rows ?? []), ...(sharedRows ?? [])].find(value => value.id === detail.sessionId);
      const displayedTurnId = row && (row.statusReadStartedAt ?? 0) > (previous?.changedAt ?? 0)
        ? row.turnId ?? null : previous ? previous.turnId ?? null : row?.turnId ?? null;
      const apply = (working: boolean, turnId: string | null, changedAt: number, fromRead = false) => {
        if (!active || revisions.get(detail.sessionId) !== revision) return;
        setActivityBySession(current => {
          if (!active || revisions.get(detail.sessionId) !== revision) return current;
          if (fromRead && current[detail.sessionId] !== previous) return current;
          if (!fromRead && !working && displayedTurnId && displayedTurnId !== turnId) return current;
          return { ...current, [detail.sessionId]: { working, turnId, changedAt } };
        });
      };
      const observedAt = Date.now();
      if (detail.working || detail.turnId && displayedTurnId !== null) {
        apply(detail.working, detail.turnId ?? null, observedAt);
        return;
      }
      // A legacy terminal signal identifies no owner. Reconcile current state
      // without treating unavailable/unknown status as completed or redirecting
      // a delayed old read onto a later activity/list/workspace generation.
      void readChatTurnStatus(detail.sessionId).then(status => {
        if (status.status === 'running' || status.status === 'idle') {
          apply(status.status === 'running', status.turnId, observedAt, true);
        }
      }).catch(() => {});
    };
    window.addEventListener(CHAT_SESSION_ACTIVITY_EVENT, handler);
    return () => { active = false; window.removeEventListener(CHAT_SESSION_ACTIVITY_EVENT, handler); };
  }, [workspaceId, rows, sharedRows, activityBySession]);

  const base = `/w/${workspaceId}/chat`;
  const onChatSurface = pathname === base;

  // Channel conversations belong in their source groups regardless of origin.
  // Only ambient web threads are demoted to Other conversations, so dock
  // activity cannot displace the chats the user deliberately started here.
  const chatRows = useMemo(
    () =>
      (rows ?? []).filter((r) => (r.transport && r.transport !== "web") || r.appOrigin === "chat" || r.appOrigin == null),
    [rows],
  );
  const ambientRows = useMemo(
    () =>
      (rows ?? []).filter((r) => (!r.transport || r.transport === "web") && r.appOrigin != null && r.appOrigin !== "chat"),
    [rows],
  );
  const personalGroups = useMemo(() => {
    const projectById = new Map((projects.data ?? []).map(project => [project.id, project]));
    const groups = new Map<string, { id: string; label: string; kind: "general" | "project" | "channel"; transport?: string; sourceLabel?: string; named?: boolean; rows: DocSession[] }>();
    for (const row of chatRows) {
      let kind: "general" | "project" | "channel" = "general";
      let id = "general";
      let label = t.generalChats;
      let sourceLabel: string | undefined;
      if (row.transport && row.transport !== "web") {
        kind = "channel";
        const channelId = row.transport === "slack" || row.transport === "feishu"
          ? row.channelId.split(":thread:")[0] : row.channelId;
        id = JSON.stringify([kind, row.transport, channelId]);
        const transport = t.roomTransport[row.transport as keyof typeof t.roomTransport] ?? row.transport;
        sourceLabel = `${transport}: ${channelId}`;
        label = row.channelName?.trim() || sourceLabel;
      } else if (row.contextProjectId) {
        kind = "project";
        const project = projectById.get(row.contextProjectId);
        id = JSON.stringify([kind, project?.id ?? null]);
        label = project?.name ?? t.otherProjects;
      }
      const group = groups.get(id) ?? { id, label, kind, transport: row.transport, sourceLabel, named: false, rows: [] };
      if (kind === "channel" && row.channelName?.trim() && !group.named) {
        group.label = row.channelName.trim();
        group.named = true;
      }
      group.rows.push(row);
      groups.set(id, group);
    }
    return [...groups.values()].sort((a, b) => {
      if (a.kind === "general") return -1;
      if (b.kind === "general") return 1;
      return b.rows[0].lastActive.localeCompare(a.rows[0].lastActive);
    });
  }, [chatRows, projects.data, t]);
  const normalGroups = personalGroups.filter(group => group.kind !== "channel");
  const channelGroups = personalGroups.filter(group => group.kind === "channel");
  const [channelsOpen, toggleChannelsOpen] = useChatGroupDisclosure(
    `doc:personal-chat-channels:${chatSessionsCacheKey(workspaceId)}`,
    activeSessionId, channelGroups.some(group => group.rows.some(row => row.id === activeSessionId)), false,
  );
  const ChannelsIcon = channelsOpen ? FolderOpen : Folder;
  const visibleAmbient = ambientRows;
  const showAmbient = othersOpen;
  const observedSessions = useObservedChatSessions(workspaceId);
  const hasWorkingRoom = needsChatActivityPoll(
    view === "workspace" ? sharedRows ?? [] : rows ?? [], activityBySession, observedSessions,
  );

  // A room may finish after the user switches to another room, at which point
  // neither of the old room's page streams remains to deliver turn_completed.
  // Poll only for work without a live observer; the authoritative list status then
  // settles the old row and stops this interval.
  useEffect(() => {
    if (!hasWorkingRoom) return;
    const poll = window.setInterval(() => {
      // A forced revalidation of the cached shared list: rows stay painted
      // while the status column catches up.
      void (view === "workspace" ? refreshShared() : refresh()).catch(() => {});
    }, ROOM_ACTIVITY_STATUS_POLL_MS);
    return () => window.clearInterval(poll);
  }, [hasWorkingRoom, refreshShared, refresh, view]);

  const onRename = useCallback(
    async (row: DocSession) => {
      setMenuFor(null);
      const next = await promptDialog({
        title: t.renameTitle,
        defaultValue: row.title,
        placeholder: t.renamePlaceholder,
        confirmLabel: t.renameConfirm,
      });
      if (!next || next.trim() === row.title) return;
      try {
        const title = next.trim();
        await renameSessionTitle(row.id, title);
        setError(null);
        // Patch the cached row so the rail (and the surface's header) show
        // the new title now; the refresh signal revalidates behind it.
        const retitle = <R extends DocSession>(list: R[]): R[] =>
          list.map((r) => (r.id === row.id ? { ...r, title } : r));
        if ("startedByUserId" in row) patchSharedChatSessions(workspaceId, retitle);
        else patchPersonalChatSessions(workspaceId, retitle);
        mutateSurfaceCache<DocSession[]>(chatArchivedSessionsCacheKey(workspaceId, view), retitle);
        dispatchChatSessionsRefresh(workspaceId);
      } catch {
        setError(t.renameFailed);
      }
    },
    [t, view, workspaceId],
  );

  /** A converged group's brain capture (unified-sessions D4); admins only. */
  const onToggleCapture = useCallback(
    async (row: WorkspaceSession) => {
      setMenuFor(null);
      const enabled = row.roomCapture === false;
      if (!(await setRoomCapture(row.id, enabled))) {
        setError(t.roomCaptureDenied);
        return;
      }
      setError(null);
      patchSharedChatSessions(workspaceId, <R extends DocSession>(list: R[]): R[] =>
        list.map((r) => (r.id === row.id ? { ...r, roomCapture: enabled } : r)));
      dispatchChatSessionsRefresh(workspaceId);
    },
    [t, workspaceId],
  );

  const onDelete = useCallback(
    async (row: DocSession) => {
      setMenuFor(null);
      const ok = await confirmDialog({
        title: t.deleteTitle,
        description: row.transport && row.transport !== "web" ? t.deleteRecordingBody : t.deleteBody,
        confirmLabel: t.deleteConfirm,
        variant: "destructive",
      });
      if (!ok) return;
      try {
        await deleteSession(row.id);
        setError(null);
        // Deleting the OPEN thread clears only the dead session selection.
        // Keep the audience in URL state: dropping `v=workspace` here makes
        // the surface default back to Personal after a Workspace delete.
        if (row.id === activeSessionId) {
          router.replace(view === "workspace" ? `${base}?v=workspace` : base, {
            scroll: false,
          });
        }
        // Drop the row from whichever cached list held it; the refresh
        // signal revalidates behind the paint.
        const without = <R extends DocSession>(list: R[]): R[] =>
          list.filter((r) => r.id !== row.id);
        patchPersonalChatSessions(workspaceId, without);
        patchSharedChatSessions(workspaceId, without);
        mutateSurfaceCache<DocSession[]>(chatArchivedSessionsCacheKey(workspaceId, view), without);
        mutateSurfaceCache<DocSession[]>(chatSharedSessionsCacheKey(workspaceId, row.contextProjectId ?? null), without);
        dispatchChatSessionsRefresh(workspaceId);
      } catch {
        setError(t.deleteFailed);
      }
    },
    [activeSessionId, base, router, t, view, workspaceId],
  );

  const assistantById = useMemo(
    () => new Map(assistants.map((a) => [a.id, a])),
    [assistants],
  );
  const primary =
    assistants.find((a) => a.kind === "primary") ?? assistants[0] ?? null;

  const onArchive = async (row: DocSession) => {
    if (archiving) return;
    setMenuFor(null);
    setArchiving(row.id);
    try {
      await setChatSessionArchived(workspaceId, view, row, true);
      setError(null);
    } catch {
      setError(t.archiveFailed);
    } finally {
      setArchiving(null);
    }
  };

  const onChatLinkClick = (event: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
        (event.currentTarget.target && event.currentTarget.target !== "_self") || event.currentTarget.hasAttribute("download")) return;
    if (navigateChatLocation(href)) event.preventDefault();
    requestSidebarClose();
  };

  const renderRow = (
    row: DocSession | WorkspaceSession,
    href: string,
  ) => {
    // Assistant identity stays in hover/focus and accessible details, leaving
    // the visible row for its title. Shared rows resolve their bound assistant.
    const rowAssistant = row.assistantId ? assistantById.get(row.assistantId) : primary;
    // ONE row renderer for both rails (chat-parity T4). Unread is a DOT, not
    // a count (multiplayer chat T7), off `last_active_at` vs this device's
    // localStorage watermark, and only where another human takes part: a
    // conversation with one human (every personal chat) is always read by
    // that human, so it never dots. The open row never dots either — the
    // surface stamps the watermark as activity lands.
    const unread =
      row.humanCount !== 1 &&
      row.id !== activeSessionId &&
      isRoomUnread(workspaceId, row.id, row.lastActive);
    // The working indicator reads every row's turn slot, personal or room.
    const working = activityBySession[row.id]?.working ?? row.status === "running";
    const title = row.title === "New Chat" && row.transport && row.transport !== "web"
      ? `${t.roomTransport[row.transport as keyof typeof t.roomTransport] ?? row.transport}: ${row.channelId}`
      : row.title;
    const attribution = "startedByUserId" in row
      ? row.startedByName ? format(t.startedBy, { name: row.startedByName }) : t.startedByUnknown
      : null;
    const transport = row.transport && row.transport !== "web"
      ? t.roomTransport[row.transport as keyof typeof t.roomTransport] ?? row.transport
      : null;
    const transportDescription = transport ? format(t.roomTransportAria, { transport }) : null;
    const workingLabel = rowAssistant
      ? format(t.workingAria, { name: rowAssistant.name })
      : t.taskExecution.phase.running;
    return (
    <div key={row.id} className={cn(styles.actionHost, styles.titleHost, "relative")} data-chat-sidebar-row>
      <Tooltip side="right" label={<span className="block max-w-[min(18rem,calc(100vw-2rem))] break-words font-normal">
        <span className="block">{title}</span>
        {rowAssistant && <span className="block opacity-70">{rowAssistant.name}</span>}
        {transportDescription && <span className="block opacity-70">{transportDescription}</span>}
        {attribution && <span className="block opacity-70">{attribution}</span>}
      </span>}>
      <Link
        href={href}
        prefetch={false}
        onClick={event => onChatLinkClick(event, href)}
        onPointerEnter={event => { if (event.pointerType !== "touch" && row.id !== activeSessionId) warmChatTranscript(row.id); }}
        onFocus={() => { if (row.id !== activeSessionId) warmChatTranscript(row.id); }}
        aria-current={row.id === activeSessionId ? "page" : undefined}
        className={cn(rowCls(row.id === activeSessionId), styles.conversation)}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1">
          <SidebarTitle>{title}</SidebarTitle>
          {working && <LoaderCircle
            className="size-3.5 shrink-0 animate-spin text-sidebar-foreground/60 motion-reduce:animate-none"
            role="status" aria-hidden={false} aria-label={workingLabel}
            data-chat-working="true"
          />}
          {unread && (
            <span
              role="status"
              aria-label={t.unreadDotAria}
              title={t.unreadDotAria}
              className="size-1.5 shrink-0 rounded-full bg-primary"
            />
          )}
        </span>
        {attribution && <span className="sr-only">{attribution}</span>}
        {rowAssistant && <span className="sr-only">{rowAssistant.name}</span>}
        {transportDescription && <span className="sr-only">{transportDescription}</span>}
      </Link>
      </Tooltip>
      <Tooltip side="right" label={t.archiveChat}>
        <button type="button" aria-label={t.archiveChat}
          disabled={archiving !== null} onClick={() => void onArchive(row)}
          className={cn(styles.hoverAction, "absolute top-1/2 right-11 flex size-11 -translate-y-1/2 items-center justify-center rounded text-sidebar-foreground/50 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground disabled:opacity-50 md:right-7 md:size-6")}>
          {archiving === row.id ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden /> : <Archive className="size-4 md:size-3.5" aria-hidden />}
        </button>
      </Tooltip>
      <Popover open={menuFor === row.id} onOpenChange={open => setMenuFor(open ? row.id : null)}>
      <PopoverTrigger render={<button
        type="button"
        aria-label={t.rowActionsAria}
        data-open={menuFor === row.id ? "" : undefined}
        className={cn(styles.hoverAction, "absolute top-1/2 right-0 flex size-11 -translate-y-1/2 items-center justify-center rounded text-sidebar-foreground/50 transition-opacity md:right-1 md:size-6")}
      />}>
        <MoreHorizontal className="size-4 md:size-3.5" aria-hidden />
      </PopoverTrigger>
      {menuFor === row.id && (
        <PopoverContent align="end" aria-label={t.rowActionsAria} className="w-40 max-w-[calc(100vw-2rem)] gap-0 p-0">
          <button type="button" disabled={archiving !== null}
            onClick={() => void onArchive(row)}
            className="flex min-h-11 w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-accent disabled:opacity-50 md:min-h-8">
            <Archive className="size-3.5" aria-hidden />
            {t.archiveChat}
          </button>
          <button
            type="button"
            onClick={() => void onRename(row)}
            className="flex min-h-11 w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-accent md:min-h-8"
          >
            <Pencil className="size-3.5" aria-hidden />
            {t.rename}
          </button>
          {"roomCapture" in row && row.roomCapture !== undefined && (
            <button
              type="button"
              onClick={() => void onToggleCapture(row)}
              className="flex min-h-11 w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-accent md:min-h-8"
            >
              <Brain className="size-3.5" aria-hidden />
              {row.roomCapture ? t.roomCaptureOff : t.roomCaptureOn}
            </button>
          )}
          <button
            type="button"
            onClick={() => void onDelete(row)}
            className="flex min-h-11 w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs text-destructive hover:bg-accent md:min-h-8"
          >
            <Trash2 className="size-3.5" aria-hidden />
            {t.delete}
          </button>
        </PopoverContent>
      )}
      </Popover>
    </div>
    );
  };

  /** Start a shared thread from the rail — the explicit create the surface's
   *  topbar also offers, so the Workspace view's rail has its own entry
   *  point. Lands on the fresh thread via the same URL state. */
  const startWorkspaceChat = useCallback(async (projectId: string | null = null) => {
    if (creatingChat) return;
    setCreatingChat(true);
    try {
      const assistant = pickPrimaryAssistant(await listWorkspaceAssistants(workspaceId, "chat", { audience: "workspace", contextProjectId: projectId }));
      if (!assistant) {
        const href = `${base}?v=workspace${projectId ? `&project=${encodeURIComponent(projectId)}` : ""}`;
        requestSidebarClose();
        if (!navigateChatLocation(href)) router.push(href, { scroll: false });
        return;
      }
      const created = await createWorkspaceSession(workspaceId, assistant.id, { contextGroupId: null, contextProjectId: projectId });
      setError(null);
      const href = `${base}?v=workspace&s=${encodeURIComponent(created.id)}`;
      if (!navigateChatLocation(href)) router.push(href, { scroll: false });
      // The fresh room must resolve as a room the moment the surface reads
      // the list (seeded even on a cold slot); the signal revalidates.
      cacheCreatedChatSession(workspaceId, created, "workspace");
      dispatchChatSessionsRefresh(workspaceId);
    } catch {
      setError(t.newWorkspaceChatFailed);
    } finally {
      setCreatingChat(false);
    }
  }, [base, creatingChat, router, t, workspaceId]);

  const handoffOwner = chatHandoffScope(workspaceId);
  const launchEpoch = useRef(0);
  useEffect(() => () => { launchEpoch.current++; }, [workspaceId, handoffOwner]);
  const startPersonalChat = async (projectId: string | null) => {
    if (creatingChat || !handoffOwner || handoffOwner !== chatHandoffScope(workspaceId)) return;
    const epoch = launchEpoch.current;
    setCreatingChat(true);
    try {
      const assistant = pickPrimaryAssistant(await listWorkspaceAssistants(workspaceId, "chat", { contextProjectId: projectId }));
      if (epoch !== launchEpoch.current || handoffOwner !== chatHandoffScope(workspaceId)) return;
      let href = `${base}?v=personal${projectId ? `&project=${encodeURIComponent(projectId)}` : ""}`;
      if (assistant) {
        const requestId = stashChatHandoff({ workspaceId, assistantId: assistant.id,
          ...(projectId ? { contextProjectId: projectId } : {}),
          draftOnly: true, text: "", ts: Date.now() });
        if (!requestId) return;
        href = personalChatHandoffPath(workspaceId, assistant.id, requestId);
      }
      requestSidebarClose();
      if (!navigateChatLocation(href)) router.push(href, { scroll: false });
    } catch {
      setError(t.railLoadFailed);
    } finally {
      setCreatingChat(false);
    }
  };

  return (
    <div className="-mx-1 flex min-w-0 flex-col gap-3 pt-1 md:-mx-[3px] md:gap-5 md:pt-0">
      {view === "personal" ? (
        <Link
          href={base}
          prefetch={false}
          onClick={event => onChatLinkClick(event, base)}
          aria-current={onChatSurface && !activeSessionId ? "page" : undefined}
          className={cn(
            rowCls(false),
            "flex items-center gap-2 text-base text-sidebar-foreground md:min-h-8 md:text-sm",
          )}
        >
          <SquarePen className="size-4 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate">{t.newChat}</span>
        </Link>
      ) : (
        <button
          type="button"
          onClick={() => void startWorkspaceChat()}
          disabled={creatingChat}
          className={cn(
            rowCls(false),
            "flex items-center gap-2 text-base text-sidebar-foreground md:min-h-8 md:text-sm disabled:opacity-50",
          )}
        >
          <SquarePen className="size-4 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate">{t.newWorkspaceChat}</span>
        </button>
      )}

      {error && (
        <p role="alert" className="px-1 text-[11px] leading-snug text-destructive">{error}</p>
      )}

      {view === "personal" && (
        <div>
          <div data-chat-history-heading className="flex min-h-11 items-center justify-between pl-2.5 text-sm font-normal text-sidebar-foreground/50 md:min-h-8">
            <span>{t.railAria}</span>
            {/* Always reserve the recovery slot so refresh failures cannot move the rail. */}
            <span className="flex size-11 shrink-0 items-center justify-center md:size-8">
              {personalUnavailable && (
                <Tooltip label={`${t.railLoadFailed} ${t.railRetry}`}>
                  <button type="button" disabled={revalidating} onClick={() => void refresh()}
                    aria-label={`${t.railLoadFailed} ${t.railRetry}`}
                    className="flex size-11 items-center justify-center rounded-md text-sidebar-foreground/60 hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sidebar-foreground disabled:opacity-50 md:size-8">
                    <RefreshCw aria-hidden className={cn("size-3.5", revalidating && "animate-spin motion-reduce:animate-none")} />
                  </button>
                </Tooltip>
              )}
            </span>
            <span role="status" className="sr-only">{personalUnavailable ? t.railLoadFailed : ""}</span>
          </div>
          <div className="flex flex-col">
            {initialPersonalLoad && !personalError && <RailRowsSkeleton />}
            {rows !== null && personalGroups.length === 0 && (
              <div className="select-none px-2 py-1 text-[12px] text-sidebar-foreground/40">
                {t.railEmpty}
              </div>
            )}
            {Boolean(projects.error) && personalGroups.some(group => group.kind === "project") && (
              <p role="alert" className="px-2 text-xs text-destructive">{t.personalProjectsFailed}</p>
            )}
            {normalGroups.map(group => (
              <PersonalChatGroup key={group.id} workspaceId={workspaceId} group={group}
                activeSessionId={activeSessionId} renderRow={renderRow}
                project={(projects.data ?? []).find(project => group.rows[0]?.contextProjectId === project.id)}
                onCreate={startPersonalChat} creating={creatingChat} activity={activityBySession} />
            ))}
            {channelGroups.length > 0 && (
              <section className={cn(styles.chatGroup, "flex flex-col gap-0.5")} data-open={channelsOpen} data-chat-channels>
                <button type="button" aria-expanded={channelsOpen} onClick={toggleChannelsOpen}
                  className={cn(styles.titleHost, "flex min-h-11 w-full min-w-0 items-center gap-2 rounded-[10px] px-2.5 text-left text-sm hover:bg-sidebar-accent md:min-h-8")}>
                  <ChannelsIcon aria-hidden className="size-4 shrink-0" />
                  <SidebarTitle>{t.channelChats}</SidebarTitle>
                </button>
                {channelsOpen && <div className="flex flex-col gap-0.5 pl-3">
                  {channelGroups.map(group => (
                    <PersonalChatGroup key={group.id} workspaceId={workspaceId} group={group}
                      activeSessionId={activeSessionId} renderRow={renderRow}
                      onCreate={startPersonalChat} creating={creatingChat} activity={activityBySession} />
                  ))}
                </div>}
              </section>
            )}
          </div>
        </div>
      )}

      {view === "workspace" && (
        <div className="flex flex-col">
          <ProjectChatGroup workspaceId={workspaceId} project={null} activeSessionId={activeSessionId}
            renderRow={renderRow} onCreate={startWorkspaceChat} creating={creatingChat} activity={activityBySession} />
          {projects.loading && initialProjectsLoad && <RailRowsSkeleton rows={2} />}
          {Boolean(projects.error) && <p role="alert" className="px-2 text-xs text-destructive">{t.projectChatsFailed}</p>}
          {(projects.data ?? []).filter(p => p.status === "active" && p.shared?.status !== "quarantined").map(project => (
            <ProjectChatGroup key={project.id} workspaceId={workspaceId} project={project} activeSessionId={activeSessionId}
              renderRow={renderRow} onCreate={startWorkspaceChat} creating={creatingChat} activity={activityBySession} />
          ))}
        </div>
      )}

      {/* The dock's rolling ambient threads — demoted below the deliberate
          lists, collapsed by default, but fully readable and continuable.
          Personal view only (they are personal sessions); hidden when none. */}
      {view === "personal" && ambientRows.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setOthersOpen((v) => !v)}
            aria-expanded={showAmbient}
            className={cn(
              sectionHeaderCls,
              "group flex min-h-11 w-full items-center gap-1 text-left transition-colors hover:text-sidebar-foreground/70 md:min-h-8",
            )}
          >
            <span className="truncate">{t.otherConversations}</span>
            <span className="shrink-0 text-sidebar-foreground/35">
              {ambientRows.length}
            </span>
            <ChevronRight
              aria-hidden
              className={cn(
                "size-3 shrink-0 text-sidebar-foreground/35 transition-transform duration-200",
                showAmbient && "rotate-90",
              )}
            />
          </button>
          {showAmbient && (
            <div className="flex flex-col gap-0.5">
              {visibleAmbient.map((row) =>
                renderRow(row, `${base}?s=${encodeURIComponent(row.id)}`),
              )}
            </div>
          )}
        </div>
      )}

    </div>
  );
}

/** Personal grouping never requests a shared transcript or changes its binding. */
function PersonalChatGroup({ workspaceId, group, activeSessionId, renderRow, project, onCreate, creating, activity }: {
  project?: ContextProject; onCreate: (projectId: string | null) => void; creating: boolean;
  activity: Record<string, RoomActivityOverride>;
  workspaceId: string;
  group: { id: string; label: string; kind: "general" | "project" | "channel"; transport?: string; sourceLabel?: string; named?: boolean; rows: DocSession[] };
  activeSessionId: string | null;
  renderRow: (row: DocSession, href: string) => React.ReactNode;
}) {
  const t = useT().chatApp;
  const scopeKey = `doc:personal-chat-group:${chatSessionsCacheKey(workspaceId)}:${group.id}`;
  const [open, toggleOpen] = useChatGroupDisclosure(
    scopeKey,
    activeSessionId, group.rows.some(row => row.id === activeSessionId), group.kind === "general",
  );
  const window = useChatGroupWindow(scopeKey, group.rows, activeSessionId);
  return <section className={cn(styles.chatGroup, "flex flex-col gap-0.5")} data-open={open} data-personal-chat-group={group.kind}>
    {group.kind === "channel" ? <button type="button"
      className={cn(styles.titleHost, "flex min-h-11 w-full min-w-0 items-center gap-2 rounded-[10px] px-2.5 text-left text-sm hover:bg-sidebar-accent md:min-h-8")}
      aria-expanded={open} onClick={toggleOpen}
      title={group.sourceLabel && group.sourceLabel !== group.label ? `${group.label} (${group.sourceLabel})` : group.label}>
      <span aria-hidden className="flex size-4 shrink-0 items-center justify-center [&>svg]:size-4" data-channel-icon={group.transport}>
        <ConnectorIcon connectorId={group.transport ?? ""} fallback={group.transport === "brain_inspection" ? <Brain className="size-4" /> : <MessageSquare className="size-4" />} />
      </span>
      <SidebarTitle>{group.label}</SidebarTitle>
    </button> : <FolderHeading name={group.label} open={open} toggleOpen={toggleOpen}
      workspaceId={workspaceId} rows={group.rows} activeSessionId={activeSessionId} activity={activity}
      audience={t.viewPersonal} description={project?.description}
      canCreate={group.kind === "general" || Boolean(project?.status === "active" && project.shared?.status !== "quarantined")}
      creating={creating} onCreate={() => onCreate(project?.id ?? null)} />}
    {open && <div className="flex flex-col gap-0.5" data-chat-group-rows>
      {window.visibleRows.map(row => renderRow(row, `/w/${workspaceId}/chat?s=${encodeURIComponent(row.id)}`))}
      {window.hasHidden && <button type="button" data-chat-show-more
        className={cn(rowCls(false), styles.conversation, "text-sidebar-foreground/50")}
        aria-label={`${t.moreChats}: ${group.label}`} onClick={window.showMore}>{t.moreChats}</button>}
    </div>}
  </section>;
}

/** Each scope has its own authorized page; a busy General list cannot hide a Project. */
function ProjectChatGroup({ workspaceId, project, activeSessionId, renderRow, onCreate, creating, activity }: {
  activity: Record<string, RoomActivityOverride>;
  workspaceId: string; project: ContextProject | null; activeSessionId: string | null;
  renderRow: (row: WorkspaceSession, href: string) => React.ReactNode;
  onCreate: (projectId: string | null) => Promise<void>; creating: boolean;
}) {
  const t = useT().chatApp;
  const rows = useProjectChatSessionsData(workspaceId, project?.id ?? null);
  const scopeKey = `doc:chat-group:${chatSharedSessionsCacheKey(workspaceId, project?.id ?? null)}`;
  const [open, toggleOpen] = useChatGroupDisclosure(
    scopeKey,
    activeSessionId, rows.data?.some(row => row.id === activeSessionId) ?? false, project === null,
  );
  const window = useChatGroupWindow(scopeKey, rows.data ?? [], activeSessionId);
  const initialLoad = useInitialRailLoad(scopeKey, rows.data !== undefined);
  const canCreate = !project || !project.shared || project.shared.myRole === "owner" || project.shared.myRole === "participant";
  return <section className={cn(styles.chatGroup, "flex flex-col gap-0.5")} data-open={open} data-workspace-chat-group={project?.id ?? "general"}>
    <FolderHeading name={project?.name ?? t.generalChats} open={open} toggleOpen={toggleOpen}
      workspaceId={workspaceId} rows={rows.data} activeSessionId={activeSessionId} activity={activity}
      hasMore={rows.hasMore} audience={t.viewWorkspace} description={project?.description}
      canCreate={canCreate} creating={creating} onCreate={() => void onCreate(project?.id ?? null)} />
    {open && <div className="flex flex-col gap-0.5" data-chat-group-rows>
      {rows.loading && initialLoad && <RailRowsSkeleton />}
      {Boolean(rows.error) && <p role="alert" className="px-2 text-xs text-destructive">{t.projectChatsFailed}</p>}
      {rows.data?.length === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">{t.workspaceRailEmpty}</p>}
      {window.visibleRows.map(row => renderRow(row, `/w/${workspaceId}/chat?v=workspace&s=${encodeURIComponent(row.id)}`))}
      {(window.hasHidden || (rows.hasMore && (rows.data?.length ?? 0) >= 50)) && <button type="button" data-chat-show-more
        className={cn(rowCls(false), styles.conversation, "text-sidebar-foreground/50 disabled:opacity-50")}
        aria-label={`${t.moreChats}: ${project?.name ?? t.generalChats}`} aria-busy={rows.paging || undefined}
        disabled={rows.paging} onClick={async () => { if (!window.hasHidden) await rows.more(); window.showMore(); }}>{t.moreChats}</button>}
    </div>}
  </section>;
}

/** A preview never fetches or changes scope; compose reuses each audience's launcher. */
function FolderHeading({ name, open, toggleOpen, workspaceId, rows, activeSessionId, activity,
  hasMore, audience, description, canCreate, creating, onCreate }: {
  name: string; open: boolean; toggleOpen: () => void; workspaceId: string;
  rows?: DocSession[]; activeSessionId: string | null; activity: Record<string, RoomActivityOverride>;
  hasMore?: boolean; audience: string; description?: string | null;
  canCreate: boolean; creating: boolean; onCreate: () => void;
}) {
  const t = useT().chatApp;
  const boundary = useAppPopupBoundary();
  const [previewOpen, setPreviewOpen] = useState(false);
  const FolderIcon = open ? FolderOpen : Folder;
  const unread = (rows ?? []).filter(row => row.humanCount !== 1 && row.id !== activeSessionId &&
    isRoomUnread(workspaceId, row.id, row.lastActive)).length;
  const active = (rows ?? []).filter(row => activity[row.id]?.working ?? row.status === "running").length;
  return <div className={cn(styles.actionHost, styles.titleHost, "relative flex items-center rounded-[10px] hover:bg-sidebar-accent")}>
    <PreviewCard.Root open={previewOpen} onOpenChange={setPreviewOpen}>
      <PreviewCard.Trigger data-chat-folder-heading delay={450} closeDelay={150} render={<button type="button" />}
        className={cn(styles.groupToggle, "flex min-h-11 w-full min-w-0 items-center gap-2 rounded-[10px] px-2.5 text-left text-sm hover:bg-sidebar-accent md:min-h-8")}
        aria-expanded={open} onClick={() => { setPreviewOpen(false); toggleOpen(); }}
        onPointerUp={event => {
          if (event.pointerType !== "mouse") event.currentTarget.focus({ preventScroll: true });
        }}>
        <FolderIcon aria-hidden className="size-4 shrink-0" />
        <SidebarTitle>{name}</SidebarTitle>
      </PreviewCard.Trigger>
      <PreviewCard.Portal>
        <PreviewCard.Positioner side="right" align="start" sideOffset={8} collisionBoundary={boundary} className="z-50">
          <PreviewCard.Popup data-chat-folder-preview className="w-72 max-w-[calc(var(--native-app-width,100vw)-1rem)] max-h-[min(80dvh,var(--available-height))] overflow-y-auto rounded-xl bg-popover p-3 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10">
            <div className="flex items-start gap-2"><Folder aria-hidden className="mt-0.5 size-4 shrink-0" /><span className="min-w-0 break-words font-medium">{name}</span></div>
            {rows && <div className="mt-2 flex items-start gap-2 text-xs text-muted-foreground"><MessageSquare aria-hidden className="size-4 shrink-0" /><span>{format(rows.length === 1 && !hasMore ? t.folderChatSummaryOne : t.folderChatSummary, {
              count: `${rows.length}${hasMore ? "+" : ""}`, unread, active,
            })}</span></div>}
            <div className="mt-2 border-t border-border pt-2 text-xs text-muted-foreground">
              <p>{audience}</p>
              {description && <p className="mt-1 whitespace-pre-wrap break-words">{description}</p>}
            </div>
          </PreviewCard.Popup>
        </PreviewCard.Positioner>
      </PreviewCard.Portal>
    </PreviewCard.Root>
    {canCreate && <button type="button" className={cn(styles.hoverAction, styles.composeAction, "absolute top-1/2 right-0 flex size-11 -translate-y-1/2 items-center justify-center rounded-md text-sidebar-foreground/60 transition-opacity hover:bg-sidebar-accent hover:text-sidebar-accent-foreground md:size-8")}
      aria-label={format(t.newChatInProject, { name })} title={format(t.newChatInProject, { name })}
      disabled={creating} onClick={() => { setPreviewOpen(false); onCreate(); }}><SquarePen aria-hidden className="size-4" /></button>}
  </div>;
}

/** Shared disclosure behavior; Personal and Work supply separate scoped keys. */
function useChatGroupDisclosure(storageKey: string, activeSessionId: string | null, containsActive: boolean, defaultOpen: boolean): [boolean, () => void] {
  const [disclosure, setDisclosure] = useState<{
    key: string; open: boolean; sessionId: string | null;
  } | null>(null);

  useEffect(() => {
    setDisclosure(null);
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (typeof saved?.open === "boolean" &&
        (saved.sessionId === null || typeof saved.sessionId === "string")) {
        setDisclosure({ key: storageKey, open: saved.open, sessionId: saved.sessionId });
      }
    } catch {
      // Storage is optional: private mode and malformed preferences use defaults.
    }
  }, [storageKey]);

  useEffect(() => {
    if (!activeSessionId) return;
    // Restoring the remembered chat after mount is still the same selection.
    // A different chat releases the old collapse, including on back navigation.
    setDisclosure(current => current && current.sessionId !== activeSessionId
      ? { ...current, sessionId: null } : current);
  }, [activeSessionId]);

  const saved = disclosure?.key === storageKey ? disclosure : null;
  // Only a different selection reveals a collapsed group. Revalidation can
  // replace every row object without undoing the user's disclosure choice.
  const open = (saved?.open ?? defaultOpen) ||
    (containsActive && saved?.sessionId !== activeSessionId);
  const toggleOpen = () => {
    const next = { open: !open, sessionId: activeSessionId };
    setDisclosure({ key: storageKey, ...next });
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Keep the current mount usable when persistence is unavailable.
    }
  };
  return [open, toggleOpen];
}

"use client";

/**
 * Feed sidebar panel — the platform-led sub-nav (docs/plans/feed-revamp.md
 * §8a, D13/D14). Structure clones `StudioSidebarPanel`.
 *
 * Three groups, top to bottom, narrowing scope as you descend:
 *
 *   - **Company** — platform-agnostic work: the company voice every platform
 *     inherits, and the Plan calendar (which filters by platform *inside* the
 *     surface rather than splitting the nav).
 *   - **Platform** — a switcher, then that platform's voice. Everything below
 *     the switcher inherits it.
 *   - **Platform drafts** — the post list ITSELF, promoted out of the page and
 *     into the sidebar (D14). A compact status filter sits in the header so
 *     the list dominates, per the locked review-queue idiom; selecting a row
 *     opens the post in place in the main pane (D15).
 *
 * Hosted account tools join the current Platform group (insights /
 * inspiration / settings). There is no second platform list: the switcher is
 * the single source of platform context, and Settings owns connection state.
 *
 * [COMP:app-web/sidebar-panel-feed]
 */

import { feedWorkspaceLifecycle } from "@/lib/offline/feed-member-authority";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Check, ChevronDown, Plus } from "lucide-react";
import { useT } from "@/lib/i18n/client";
import { cn } from "@/lib/utils";
import { useCachedResource } from "@/lib/surface-cache";
import {
  feedSessionsCacheKey,
  feedWorkspaceCacheKey,
} from "@/lib/surface-prefetch";
import {
  loadFeedPlatformSessions,
  loadFeedWorkspaceRecord,
  feedSessionAssistantIds,
  type FeedPlatformSessions,
  type FeedWorkspaceRecord,
} from "@/lib/feed-surface-cache";
import {
  FEED_GROUPS,
  FEED_CURRENT_PLATFORM_EVENT,
  FEED_PLATFORMS,
  feedPath,
  feedPlatformFromPathname,
  feedPostIdFromPathname,
  feedSectionFromPathname,
  feedPostPath,
  isConnectableFeedPlatform,
  resolveCurrentFeedPlatform,
  setCurrentFeedPlatform,
  type FeedPlatform,
} from "@/lib/feed-nav";
import {
  POST_QUEUE_STATUSES,
  buildPostQueue,
  filterQueue,
  parseQueueFilter,
  type PostQueueFilter,
  type PostQueueItem,
} from "@/lib/feed-posts";
import { PlatformIcon } from "@/components/feed/platform-icon";
import { StatusDot } from "@/components/feed/feed-status";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { breakGlassDepartment } from "@/lib/api/departments";
import { format } from "@/lib/i18n/format";
import { promptDialog } from "@/components/ui/prompt-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/skeleton";
import { joinTeamspace, listJoinableTeamspaces, type JoinableTeamspace } from "@/lib/api/teamspaces";
import { useSidebarData } from "@/components/doc/doc-sidebar-data";
import { requestSidebarClose } from "@/lib/sidebar-close";
import { useLeasedResource, useSurfaceContentRenewal } from "@/lib/offline/surface-content-cache";

export function FeedSidebarPanel({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const tf = t.feedPage;
  const pathname = usePathname() ?? "";
  const router = useRouter();
  const { reloadSidebar } = useSidebarData();

  // Both the profile rail and its post list use the shell's member-scoped record.
  const workspaceKey = feedWorkspaceCacheKey(workspaceId);
  const workspace = useCachedResource<FeedWorkspaceRecord>(workspaceKey, () =>
    loadFeedWorkspaceRecord(workspaceId, workspaceKey),
    feedWorkspaceLifecycle,
  );
  useSurfaceContentRenewal(workspace.refresh, workspace.data !== undefined);
  const profiles = useMemo(
    () => workspace.data?.profiles ?? [],
    [workspace.data],
  );

  // ── Current platform ────────────────────────────────────────────────────
  // The URL is authoritative AND available during render, so it resolves
  // synchronously: waiting for an effect would paint the wrong platform for a
  // frame on every `/feed/<platform>/…` route, and render it wrong on the
  // server. Only the localStorage fallback (used by Company routes, which
  // carry no platform) has to wait for mount.
  const urlPlatform = feedPlatformFromPathname(pathname);
  const [storedPlatform, setStoredPlatform] = useState<FeedPlatform | null>(
    null,
  );
  useEffect(() => {
    setStoredPlatform(
      resolveCurrentFeedPlatform({
        workspaceId,
        pathname: null,
        connectedPlatforms: profiles.map((p) => p.platform),
      }),
    );
  }, [workspaceId, profiles]);
  useEffect(() => {
    const onPlatformChanged = (event: Event) => {
      const detail = (event as CustomEvent<{
        workspaceId?: string;
        platform?: string;
      }>).detail;
      if (
        detail?.workspaceId === workspaceId
        && detail.platform
        && FEED_PLATFORMS.includes(detail.platform as FeedPlatform)
      ) {
        setStoredPlatform(detail.platform as FeedPlatform);
      }
    };
    window.addEventListener(FEED_CURRENT_PLATFORM_EVENT, onPlatformChanged);
    return () =>
      window.removeEventListener(FEED_CURRENT_PLATFORM_EVENT, onPlatformChanged);
  }, [workspaceId]);
  const platform = urlPlatform ?? storedPlatform ?? FEED_PLATFORMS[0];

  function switchPlatform(next: FeedPlatform) {
    setCurrentFeedPlatform(workspaceId, next);
    setStoredPlatform(next);
    // On a platform-scoped route the URL is authoritative, so switching has
    // to navigate or the sidebar would disagree with the pane.
    if (pathname.includes(`/feed/${platform}/`)) {
      router.push(pathname.replace(`/feed/${platform}/`, `/feed/${next}/`));
    }
  }

  // ── The post list (D14) ─────────────────────────────────────────────────
  // One platform's sessions for every distribution assistant, from the key
  // the per-platform posts list reads too (`feed-sessions:<wid>:<viewer>:
  // <platform>`), so the rail and the pane never pay for the same list
  // twice and cannot disagree. The loader resolves the assistant set from
  // the workspace record itself - joining that record's in-flight load on a
  // cold start rather than waiting on it through a second effect (N7) - and
  // the local "posts changed" signal marks the family stale, so this
  // persistent panel carries no refetch listener of its own (N3).
  const sessionsKey = feedSessionsCacheKey(workspaceId, platform);
  const sessionsResource = useLeasedResource<FeedPlatformSessions>(
    sessionsKey,
    () =>
      loadFeedPlatformSessions({
        workspaceId,
        platform,
        sessionsKey,
        workspaceKey,
      }),
  );
  const items = useMemo<PostQueueItem[]>(
    () => {
      const allowed = new Set(workspace.data ? feedSessionAssistantIds(workspace.data) : []);
      return buildPostQueue((sessionsResource.data ?? []).filter(row => allowed.has(row.assistantId)));
    },
    [sessionsResource.data, workspace.data],
  );
  const [filter, setFilter] = useState<PostQueueFilter>("all");

  // Seed the filter from `?status=` ONCE. The Approvals panel deep-links
  // `/feed/inbox`, which forwards here carrying the intent; after that the
  // operator owns the filter, so a later navigation must not yank it back.
  const searchParams = useSearchParams();
  const seededFilter = useRef(false);
  useEffect(() => {
    if (seededFilter.current) return;
    const fromUrl = searchParams.get("status");
    if (!fromUrl) return;
    seededFilter.current = true;
    setFilter(parseQueueFilter(fromUrl));
  }, [searchParams]);

  // The platform resolves in two steps (URL synchronously, then the stored
  // fallback); each platform is its own cache key, so the slower of two
  // loads can no longer paint the wrong platform's list over the right one.
  const visible = useMemo(() => filterQueue(items, filter), [items, filter]);
  const activePostId = feedPostIdFromPathname(pathname);
  const reviewCount = useMemo(
    () => items.filter((i) => i.status === "review").length,
    [items],
  );

  const rowCls = (activeRow: boolean) =>
    cn(
      "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors",
      activeRow
        ? "doc-nav-active font-medium text-sidebar-accent-foreground"
        : "text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
    );

  const groupLabelCls =
    "px-1 pb-1 text-[11px] font-semibold uppercase tracking-wide text-sidebar-foreground/45";

  const companyGroup = FEED_GROUPS[0];
  const platformGroup = FEED_GROUPS[1];
  const hostedSections = FEED_GROUPS[2].sections;
  const currentProfile = profiles.find((p) => p.platform === platform);
  const visibleHostedSections = currentProfile
    ? hostedSections
    : isConnectableFeedPlatform(platform)
      ? hostedSections.filter((section) => section.key === "settings")
      : [];

  return (
    <nav
      aria-label={tf.sectionsAriaLabel}
      className="flex flex-col gap-4 px-1 pt-1"
    >
      {/* ── Company ─────────────────────────────────────────────────────── */}
      <div className="flex flex-col gap-0.5">
        <div className={groupLabelCls}>{tf.groups.company}</div>
        <ul className="flex flex-col gap-0.5">
          {companyGroup.sections.map((s) => {
            const href = feedPath(workspaceId, {
              segment: s.segment || undefined,
            });
            // Exact-match: Plan owns the bare `/feed` index and would
            // otherwise stay lit on every child route.
            const activeRow = pathname === href;
            return (
              <li key={s.key}>
                <Link
                  href={href}
                  aria-current={activeRow ? "page" : undefined}
                  onClick={requestSidebarClose}
                  className={rowCls(activeRow)}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {tf.sections[s.key]}
                  </span>
                </Link>
              </li>
            );
          })}
          {workspace.data?.role === "owner" && workspace.data.workspaceId === workspaceId && (
            <li>
              <OwnerTeamspacePicker key={workspaceKey} workspaceId={workspaceId} onJoined={reloadSidebar} />
            </li>
          )}
        </ul>
      </div>

      {/* ── Platform (one switcher + scoped Create / hosted tools) ───────── */}
      <div className="flex flex-col gap-0.5">
        <div className={groupLabelCls}>{tf.groups.platform}</div>
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={tf.platformPickerAria}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-sidebar-foreground/80 transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
          >
            <PlatformIcon platform={platform} className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-left font-medium">
              {tf.platformLabels[platform]}
            </span>
            <ChevronDown className="size-3.5 shrink-0 opacity-60" aria-hidden />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-44">
            {FEED_PLATFORMS.map((p) => {
              const connected = profiles.some((x) => x.platform === p);
              const status = connected
                ? tf.platformStatusConnected
                : p === "email"
                  ? tf.platformStatusNative
                : isConnectableFeedPlatform(p)
                  ? tf.platformStatusNotConnected
                  : tf.platformStatusComingSoon;
              return (
                <DropdownMenuItem key={p} onClick={() => switchPlatform(p)}>
                  <PlatformIcon platform={p} className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">
                    {tf.platformLabels[p]}
                  </span>
                  <span className="text-[10px] text-muted-foreground">
                    {status}
                  </span>
                  {p === platform ? (
                    <Check className="size-3.5 shrink-0" aria-hidden />
                  ) : null}
                </DropdownMenuItem>
            );
          })}
          </DropdownMenuContent>
        </DropdownMenu>
        <ul className="flex flex-col gap-0.5">
          {(platform === "email" ? [] : platformGroup.sections).map((s) => {
            const href = feedPath(workspaceId, {
              platform,
              segment: s.segment,
            });
            const activeRow = pathname === href;
            return (
              <li key={s.key}>
                <Link
                  href={href}
                  aria-current={activeRow ? "page" : undefined}
                  onClick={requestSidebarClose}
                  className={rowCls(activeRow)}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {tf.sections[s.key]}
                  </span>
                </Link>
              </li>
              );
            })}
          {visibleHostedSections.map((s) => {
            const href = feedPath(workspaceId, {
              platform,
              segment: s.segment,
            });
            const activeRow =
              s.key === "settings"
                ? feedSectionFromPathname(pathname) === "settings"
                : pathname.startsWith(href);
            return (
              <li key={s.key}>
                <Link
                  href={href}
                  aria-current={activeRow ? "page" : undefined}
                  onClick={requestSidebarClose}
                  className={rowCls(activeRow)}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {!currentProfile && s.key === "settings"
                      ? tf.connection.connectCta
                      : tf.sections[s.key]}
                  </span>
                  {s.key === "settings" ? (
                    <span
                      aria-hidden
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        currentProfile
                          ? "bg-foreground/45"
                          : "border border-sidebar-foreground/35",
                      )}
                    />
                  ) : null}
                </Link>
              </li>
            );
          })}
        </ul>
      </div>

      {/* ── Platform drafts: the post list itself (D14) ──────────────────── */}
      <div className="flex min-h-0 flex-col gap-0.5">
        <div className="flex items-center gap-1 pb-1 pl-1 pr-0.5">
          <span className={cn(groupLabelCls, "flex-1 p-0")}>
            {tf.groups.drafts}
          </span>
          {reviewCount > 0 ? (
            <span
              aria-label={tf.inboxBadgeAria.replace(
                "{count}",
                String(reviewCount),
              )}
              className="inline-flex min-w-[18px] shrink-0 items-center justify-center rounded-full bg-foreground px-1.5 text-[10px] font-semibold leading-[18px] text-background"
            >
              {reviewCount > 99 ? "99+" : reviewCount}
            </span>
          ) : null}
          {/* Compact filter, not a tall option list: the sidebar's job here
              is to LIST posts, so the filter collapses into its header. */}
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={tf.posts.filterAria}
              className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded px-1 text-[10px] font-medium uppercase tracking-wide text-sidebar-foreground/45 transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              {filter === "all" ? tf.posts.filterAll : tf.posts.status[filter]}
              <ChevronDown className="size-3" aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-40">
              <DropdownMenuItem onClick={() => setFilter("all")}>
                <span className="min-w-0 flex-1">{tf.posts.filterAll}</span>
                <span className="text-[10px] tabular-nums text-muted-foreground">
                  {items.length}
                </span>
              </DropdownMenuItem>
              {POST_QUEUE_STATUSES.map((status) => (
                <DropdownMenuItem key={status} onClick={() => setFilter(status)}>
                  <StatusDot status={status} />
                  <span className="min-w-0 flex-1">
                    {tf.posts.status[status]}
                  </span>
                  <span className="text-[10px] tabular-nums text-muted-foreground">
                    {items.filter((i) => i.status === status).length}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        <ul className="flex flex-col gap-0.5">
          {visible.map((item) => {
            const href = feedPostPath(
              workspaceId,
              item.platform,
              item.sessionId,
            );
            const activeRow = activePostId === item.sessionId;
            return (
              <li key={item.sessionId}>
                <Link
                  href={href}
                  aria-current={activeRow ? "page" : undefined}
                  // Drawer hygiene (M7): a post row navigates, so it closes
                  // the phone drawer - the extra tap in report D's flow 3.
                  onClick={requestSidebarClose}
                  className={rowCls(activeRow)}
                >
                  <StatusDot status={item.status} />
                  <span className="min-w-0 flex-1 truncate text-[13px]">
                    {item.title}
                  </span>
                </Link>
              </li>
            );
          })}
          {visible.length === 0 ? (
            <li className="px-2 py-1.5 text-[12px] text-sidebar-foreground/45">
              {filter === "all" ? tf.posts.empty : tf.posts.emptyFiltered}
            </li>
          ) : null}
          <li>
            <Link
              href={feedPath(workspaceId, { platform, segment: "posts" })}
              onClick={requestSidebarClose}
              className={cn(rowCls(false), "text-[13px]")}
            >
              <Plus className="size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{tf.posts.newPost}</span>
            </Link>
          </li>
        </ul>
      </div>
    </nav>
  );
}

function OwnerTeamspacePicker({ workspaceId, onJoined }: { workspaceId: string; onJoined: () => void }) {
  const copy = useT();
  const t = copy.docPage;
  const [open, setOpen] = useState(false);
  const [spaces, setSpaces] = useState<JoinableTeamspace[] | null>(null);
  const [error, setError] = useState<"load" | "join" | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [joined, setJoined] = useState("");
  const [retry, setRetry] = useState(0);
  const promptOwner = useRef<AbortController | null>(null);
  useEffect(() => () => promptOwner.current?.abort(), []);

  useEffect(() => {
    if (!open) return;
    let current = true;
    setSpaces(null);
    setError(null);
    listJoinableTeamspaces(workspaceId).then(
      rows => { if (current) setSpaces(rows); },
      () => { if (current) setError("load"); },
    );
    return () => { current = false; };
  }, [workspaceId, open, retry]);

  async function join(space: JoinableTeamspace) {
    setPending(space.id);
    setError(null);
    setJoined("");
    try {
      const department = space.department;
      if (department) {
        const controller = new AbortController();
        promptOwner.current = controller;
        const reason = (await promptDialog({
          title: format(t.teamspaceJoinDepartment, { name: department.name }),
          description: copy.departmentAccess.breakGlassDescription,
          placeholder: copy.departmentAccess.breakGlassReason,
          confirmLabel: copy.departmentAccess.breakGlass,
          cancelLabel: copy.departmentAccess.cancel,
          signal: controller.signal,
        }))?.trim();
        if (!reason || controller.signal.aborted) return;
        await breakGlassDepartment(workspaceId, department.id, reason);
      } else {
        await joinTeamspace(workspaceId, space.id);
      }
      setSpaces(rows => rows?.filter(row => row.id !== space.id && (!department || row.department?.id !== department.id)) ?? null);
      setJoined(department?.name ?? space.name);
      onJoined();
    } catch {
      setError("join");
    } finally {
      setPending(null);
    }
  }

  return <>
    <Button variant="ghost" aria-expanded={open} disabled={pending !== null}
      className="w-full justify-start gap-2 px-2 font-normal"
      onClick={() => { setJoined(""); setOpen(!open); }}>
      {t.teamspaceJoinTitle}
      <ChevronDown aria-hidden className={cn("size-3.5", open && "rotate-180")} />
    </Button>
    {open && <div className="space-y-1 px-2 py-1.5 text-xs">
      {joined && <p role="status">{format(t.teamspaceJoined, { name: joined })}</p>}
      {error && <div role="alert">
        <p>{error === "load" ? t.teamspaceJoinLoadFailed : t.teamspaceJoinFailed}</p>
        <Button variant="link" size="sm" onClick={() => setRetry(n => n + 1)}>{copy.feedPage.shell.retry}</Button>
      </div>}
      {!spaces && !error && <Skeleton className="h-8 w-full" />}
      {spaces?.length === 0 && <p className="text-muted-foreground">{t.teamspaceJoinEmpty}</p>}
      {spaces?.map(space => <div key={space.id} className="flex items-center justify-between gap-2">
        <span className="min-w-0 break-words">{space.name}
          {space.department && <span className="block text-muted-foreground">{space.department.name}</span>}
        </span>
        <Button size="sm" variant="outline" disabled={pending !== null} aria-busy={pending === space.id}
          aria-label={format(t.teamspaceJoinNamed, { name: space.name })} onClick={() => void join(space)}>
          {t.teamspaceJoinAction}
        </Button>
      </div>)}
    </div>}
  </>;
}

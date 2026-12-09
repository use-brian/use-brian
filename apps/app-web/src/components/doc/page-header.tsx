"use client";

/**
 * Page location and actions, embedded in the shared window toolbar by DocShell.
 *
 *   [ Teamspace › Ancestor › 📄 Current ]         [saved?] [avatars] [Share] [★] [⋯]
 *
 * Left: the location **breadcrumb** (teamspace → ancestors → current page);
 * the current crumb is click-to-rename (`onRenameValue`), followed by a
 * **Published badge** when the page is currently live on the web (resolved,
 * cascade-aware `view.published`; links to `/share/p/<id>`; refreshed via
 * `getView` when the Share dialog reports a publish change). Right, an action
 * cluster that mirrors Notion:
 *   - **Saved chip** — LEFTMOST, shown only while the doc is connected +
 *     synced. Reconnecting / Offline live in the workspace bottom status bar
 *     (`workspace-chrome.tsx`), fed by `publishCollabLive`.
 *   - **Presence face-pile** — live collaborators from the shared Yjs
 *     awareness (`usePresence` over the lifted `provider`).
 *   - **Share** — opens the internal sharing controls; Copy link chooses the
 *     deployment's supported alias, ID handoff, or canonical URL.
 *   - **Favorite star** — toggles saved/draft (a saved page is a Favorite).
 *   - **⋯ menu** — Find / Duplicate / Full width / Delete, via the on-brand
 *     `DropdownMenu` + `confirmDialog` for the destructive delete. Also the
 *     entry point for "Link a recording" (`onLinkRecording`, present only when
 *     the page carries no recording) — most pages never link one, so the
 *     affordance lives here rather than as always-visible chrome in the body.
 *
 * The big editable title lives in the page *body* (`PageTitle`) — the bar is
 * chrome, the title is content. DocTopBar hosts this alongside navigation on
 * desktop and wraps it into a second 44px row on phones, without a second copy.
 *
 * [COMP:app-web/page-header]
 */

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { Check, Globe, Lock, MoreHorizontal, Star, Trash2 } from "lucide-react";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { MeetingTagRulesMenuItem, MeetingTagRulesDialog } from "@/components/recordings/meeting-tags-panel";
import { Switch } from "@/components/ui/switch";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  deleteView,
  downloadPageExport,
  type PageExportFormat,
  fetchPageMarkdown,
  getView,
  importDocument,
  ingestViewToBrain,
  saveView,
  setViewBrainSync,
  unsaveView,
  type ViewMetadata,
} from "@/lib/api/views";
import type { Crumb } from "@/lib/sidebar-tree";
import type { CollabStatus } from "@/lib/collab/use-collab-provider";
import { usePresence } from "@/lib/collab/use-presence";
import { useT, format } from "@/lib/i18n/client";
import { Breadcrumb, type BreadcrumbTeamspace } from "./breadcrumb";
import { PresenceAvatars } from "./presence-avatars";
import { ScheduleBadge, ScheduleMenuSection } from "./schedule-badge";
import { PageWorkflowRuns, PageWorkflowRunsMenuSection } from "./page-workflow-runs";
import {
  PageActionButtons,
  PageActionMenuItems,
  type PageActionFeedback,
} from "./page-action-buttons";
import { CommentHistory } from "./comment-history";
import { docPublicUrl } from "@/lib/doc-public-url";
import { docPagePath } from "@/lib/doc-page-url";
import { bestInternalShareLink } from "@/lib/api/internal-links";
import { buildNativeOpenUrl } from "@use-brian/shared/desktop-links";
import { desktopBridge } from "@/lib/desktop-auth-source";
import { useWorkspaceContext } from "@/lib/workspace-context";
import { ShareDialog } from "./share-dialog";
import { ContextScopeChips } from "@/components/context/context-scope-chips";
import {
  listContextProjects,
  type ContextProject,
} from "@/lib/api/context-scopes";

type PageHeaderProps = {
  /** Compact content hosted directly inside the window toolbar. */
  embedded?: boolean;
  view: ViewMetadata;
  /** Ancestor chain root → … → active (for the breadcrumb). */
  breadcrumb: Crumb[];
  /** Page-tree container; null is Private, undefined while the list resolves. */
  teamspace: BreadcrumbTeamspace | null | undefined;
  /** Shared collab provider — drives the live presence face-pile. */
  provider: HocuspocusProvider | null;
  status: CollabStatus;
  synced: boolean;
  /** Navigate to a page id, or to the workspace home with `null`. */
  onNavigate: (viewId: string | null) => void;
  onMutated: (next: ViewMetadata) => void;
  onDeleted: () => void;
  /** Commit a new title directly — drives the breadcrumb's inline rename. */
  onRenameValue: (id: string, name: string) => void;
  onDuplicate: (id: string) => void;
  /** Search is local read-only state; absent when no searchable editor is hosted. */
  onFind?: () => void;
  /** Snapshot this page's current content as a reusable custom template (the
   *  ⋯ menu "Save as template"). When absent the item is hidden. */
  onSaveAsTemplate?: (id: string) => void;
  /** Open the "Link a recording" picker in the doc body (the ⋯ menu entry
   *  point for the manual link, recordings.md → "Two ways a page gets a
   *  recording"). Passed only when the page has NO recording — an anchor-
   *  derived or already-linked page hides the item. */
  onLinkRecording?: () => void;
  /** Current Notion-style page-width mode (false = constrained column). */
  fullWidth: boolean;
  /** Flip the page-width mode (per-page, persisted). Lives in the ⋯ menu. */
  onToggleFullWidth: (next: boolean) => void;
  /** The requesting member's own clearance — bounds the clearance picker. */
  memberClearance: Clearance;
  /** Set the page's clearance (per-page, persisted). Server rejects above
   *  the member's own clearance; declassify is confirmed first. */
  onChangeClearance: (next: Clearance) => void;
  /** The workspace's doc assistant id — lets the read-only History panel
   *  attribute assistant rows with the real assistant identity. */
  assistantId?: string;
  /** The signed-in viewer — History labels their own comment rows by name. */
  currentUser: { id: string; name: string; avatarUrl?: string | null };
};

type Clearance = "public" | "internal" | "confidential";
const CLEARANCE_RANK: Record<Clearance, number> = {
  public: 1,
  internal: 2,
  confidential: 3,
};
const CLEARANCE_ORDER: Clearance[] = ["public", "internal", "confidential"];

export function PageHeader({
  embedded = false,
  view,
  breadcrumb,
  teamspace,
  provider,
  status,
  synced,
  onNavigate,
  onMutated,
  onDeleted,
  onRenameValue,
  onDuplicate,
  onFind,
  onSaveAsTemplate,
  onLinkRecording,
  fullWidth,
  onToggleFullWidth,
  memberClearance,
  onChangeClearance,
  assistantId,
  currentUser,
}: PageHeaderProps) {
  const dict = useT();
  const t = dict.docPage;
  const workspace = useWorkspaceContext();
  const [tagRulesOpen, setTagRulesOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [projects, setProjects] = useState<ContextProject[]>([]);

  useEffect(() => {
    let cancelled = false;
    void listContextProjects(view.workspaceId, true)
      .then((rows) => { if (!cancelled) setProjects(rows); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [view.workspaceId]);

  const presence = usePresence(provider);
  const isSaved = view.state === "saved";
  const live = status === "connected" && synced;

  // Published badge — the RESOLVED live-on-the-web state (cascade-aware: a
  // published grant on this page or an ancestor). Header-local because the
  // field rides only the canonical `GET /api/views/:id` payload: mutating
  // endpoints omit it, and `onMutated` replaces the view wholesale, so
  // reading `view.published` directly would blink the badge off on every
  // save/unsave. A payload without the field keeps the last known state for
  // the SAME page; a different page's field-less payload (e.g. a fresh draft
  // response) resets to hidden until the canonical fetch lands.
  const [published, setPublished] = useState(view.published === true);
  const publishedViewIdRef = useRef(view.id);
  useEffect(() => {
    if (typeof view.published === "boolean") {
      publishedViewIdRef.current = view.id;
      setPublished(view.published);
    } else if (publishedViewIdRef.current !== view.id) {
      publishedViewIdRef.current = view.id;
      setPublished(false);
    }
  }, [view.id, view.published]);

  // Re-resolve after the Share dialog publishes/unpublishes. A full re-fetch
  // (not the dialog's direct state) keeps the badge truthful under the
  // subtree cascade: unpublishing a child of a published ancestor leaves the
  // page publicly reachable, and only the server can answer that.
  async function refreshPublished() {
    try {
      const fresh = await getView(view.id);
      if (publishedViewIdRef.current === fresh.id) {
        setPublished(fresh.published === true);
      }
    } catch {
      // Keep the last known state; the next page load re-resolves.
    }
  }


  async function toggleFavorite() {
    setBusy(true);
    setError(null);
    try {
      const updated = isSaved ? await unsaveView(view.id) : await saveView(view.id);
      onMutated(updated);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(format(isSaved ? t.unsaveFailed : t.saveFailed, { message }));
    } finally {
      setBusy(false);
    }
  }

  // Flip the per-page "Sync to brain" toggle. Enabling it auto-ingests on the
  // next authored-content change; we also kick one ingest now so an already-
  // written page enters the brain immediately. Reflects via `onMutated`.
  async function toggleBrainSync(next: boolean) {
    setError(null);
    try {
      const updated = await setViewBrainSync(view.id, next);
      onMutated(updated);
      if (next) {
        // Best-effort immediate sync; the server queues it in the background.
        await ingestViewToBrain(view.id).catch(() => {});
        setNotice(t.brainSyncOnNotice);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(format(t.brainSyncFailed, { message }));
    }
  }

  // A page action run from the phone `...` menu reports here (the menu has
  // closed by the time the run resolves), into the header's own notice /
  // error line - the same lines Copy link and Export already use.
  function showActionFeedback(feedback: PageActionFeedback) {
    if (feedback.tone === "ok") {
      setError(null);
      setNotice(feedback.text);
      window.setTimeout(() => setNotice(null), 6000);
    } else {
      setError(feedback.text);
    }
  }

  async function handleDelete() {
    const ok = await confirmDialog({
      title: t.deleteConfirmTitle,
      description: t.deleteConfirm,
      confirmLabel: t.deleteConfirmAction,
      cancelLabel: t.cancel,
      variant: "destructive",
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await deleteView(view.id);
      onDeleted();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(format(t.saveFailed, { message }));
      setBusy(false);
    }
  }

  // Copy the page as Markdown to the clipboard (reuses the export endpoint, so
  // copy and file-export never drift). Transient success notice, like Share.
  async function handleCopyMarkdown() {
    setError(null);
    try {
      const md = await fetchPageMarkdown(view.id);
      await navigator.clipboard.writeText(md);
      setNotice(t.copiedAsMarkdown);
      window.setTimeout(() => setNotice(null), 1600);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(format(t.copyFailed, { message }));
    }
  }

  // PAGE-5 — copy the deployment-supported internal page URL from Notion's ⋯
  // menu. The Share dialog uses the same selector. Transient "Link copied"
  // notice, like copy-as-Markdown.
  async function handleCopyLink() {
    setError(null);
    try {
      const { url } = await bestInternalShareLink({ workspaceId: view.workspaceId, pageId: view.id });
      await navigator.clipboard.writeText(url);
      setNotice(t.headerLinkCopied);
      window.setTimeout(() => setNotice(null), 1600);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(format(t.copyFailed, { message }));
    }
  }

  function handleOpenDesktop() {
    const url = docPublicUrl(docPagePath(view.workspaceId, view.id));
    if (!url) return;
    const link = document.createElement("a");
    link.href = buildNativeOpenUrl(url);
    link.rel = "noreferrer";
    link.click();
  }

  // Download the page as .md / .docx / .pdf (blob via authFetch — see the SDK note).
  async function handleExport(fmt: PageExportFormat) {
    setError(null);
    try {
      await downloadPageExport(view.id, fmt, view.name);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(format(t.exportFailed, { message }));
    }
  }

  // Import a .docx/.md file as a NEW page, then navigate to it (journey A).
  const importInputRef = useRef<HTMLInputElement>(null);
  async function handleImportPicked(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // allow re-picking the same file
    if (!file) return;
    setError(null);
    try {
      const result = await importDocument(view.workspaceId, file, "page");
      if (result.pageId) {
        setNotice(t.importedToPage);
        window.setTimeout(() => setNotice(null), 1600);
        onNavigate(result.pageId);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(format(t.importFailed, { message }));
    }
  }

  return (
    <div data-doc-chrome data-page-header className={cn("relative flex min-w-0 flex-col [&_nav_button]:min-h-11 md:[&_nav_button]:min-h-8", !embedded && "border-b border-border")}>
      <div className={cn("flex h-11 min-w-0 items-center justify-between gap-1 md:h-10 md:gap-2", !embedded && "pl-3 pr-2 md:pl-4 md:pr-3")}>
        <div className="flex min-w-0 flex-1 items-center self-stretch">
          <Breadcrumb
            crumbs={breadcrumb}
            teamspace={teamspace}
            onNavigate={onNavigate}
            onRenameCurrent={(name) => onRenameValue(view.id, name)}
          />
          {view.projectId ? (
            <div className="ml-2 shrink-0">
              <ContextScopeChips
                teamId={null}
                projectId={view.projectId}
                teams={[]}
                projects={projects}
              />
            </div>
          ) : null}
          {/* Published badge — the page is live on the web (directly or via a
              published ancestor), so edits here are publicly visible. Links
              to the public view so an editor can see what others see. */}
          {published ? (
            <a
              href={docPublicUrl(`/share/p/${view.id}`) ?? undefined}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={t.publishedBadge}
              title={t.publishedBadgeTitle}
              className="ml-2 inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-600 transition-colors hover:bg-emerald-500/20 dark:text-emerald-400"
            >
              <Globe className="size-3" aria-hidden />
              <span className="hidden sm:inline">{t.publishedBadge}</span>
            </a>
          ) : null}
          <div data-doc-chrome data-page-header-drag-region aria-hidden="true" className="hidden flex-1 self-stretch md:block" />
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {/* Save-state indicator - LEFTMOST. A calm "Saved" chip when the
              doc is connected + synced (PAGE-1: Notion always affirms the page
              is persisted). The unhealthy states (Reconnecting / Offline) are
              reported by the workspace bottom status bar, not here. */}
          {live ? (
            <span
              className="hidden items-center gap-1 px-1.5 text-xs text-muted-foreground xl:inline-flex"
              aria-label={t.headerSaved}
            >
              <Check className="h-3 w-3" aria-hidden />
              {t.headerSaved}
            </span>
          ) : null}

          <ClearancePill
            clearance={(view.clearance ?? "internal") as Clearance}
            memberClearance={memberClearance}
            onChange={onChangeClearance}
            t={t}
          />

          {/* Schedule badge (migration 229) — the recurring "research & update
              this page" jobs the assistant set up. Only renders when the page
              has at least one enabled schedule targeting it. Below `xl` it,
              the page actions and the runs chip live in the `...` menu instead
              (responsive contract M8; report B row 32): together they overran
              the 332px action column and pushed the menu off-screen. */}
          {view.scheduledJobs && view.scheduledJobs.length > 0 && (
            <ScheduleBadge jobs={view.scheduledJobs} className="hidden xl:inline-flex" />
          )}

          {/* Page-action buttons (mig 321) — the human approval gesture.
              Self-fetches; renders nothing when no binding resolves. */}
          <PageActionButtons
            pageId={view.id}
            workspaceId={view.workspaceId}
            className="hidden xl:flex"
          />

          {/* Workflow runs this page triggered (migration 282) — self-fetches
              and renders nothing unless the page has fired a run. */}
          <PageWorkflowRuns
            pageId={view.id}
            workspaceId={view.workspaceId}
            className="hidden xl:inline-flex"
          />

          <div className="hidden lg:contents"><PresenceAvatars users={presence} /></div>

          <ShareDialog
            pageId={view.id}
            workspaceId={view.workspaceId}
            currentUser={currentUser}
            canManageLinkAlias={workspace.role === "owner" || workspace.role === "admin" || view.createdBy === currentUser.id}
            onPublishChanged={() => void refreshPublished()}
          />

          {/* History — icon-only, grouped with the favorite star + overflow
              menu as the trailing icon cluster. */}
          <CommentHistory
            pageId={view.id}
            assistantId={assistantId}
            currentUser={currentUser}
            originPrompt={view.originPrompt}
          />

          <button
            type="button"
            onClick={toggleFavorite}
            disabled={busy}
            aria-pressed={isSaved}
            aria-label={isSaved ? t.headerFavoriteRemove : t.headerFavoriteAdd}
            title={isSaved ? t.headerFavoriteRemove : t.headerFavoriteAdd}
            className="inline-flex size-11 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50 md:size-8"
          >
            <Star
              className={
                isSaved ? "size-4 fill-amber-400 text-amber-500" : "size-4"
              }
              aria-hidden
            />
          </button>

          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  aria-label={t.headerMoreAria}
                  className="inline-flex size-11 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground aria-expanded:bg-muted md:size-8"
                >
                  <MoreHorizontal className="size-4" aria-hidden />
                </button>
              }
            />
            <DropdownMenuContent className="max-w-[calc(100vw-1rem)]">
              {onFind ? (
                <DropdownMenuItem onClick={onFind} className="max-md:min-h-11">
                  {t.find.label}
                </DropdownMenuItem>
              ) : null}
              {view.anchorKey === "meeting-notes-folder" && <MeetingTagRulesMenuItem workspaceId={view.workspaceId} pageId={view.id} onOpen={() => setTagRulesOpen(true)} />}
              {/* Phone home of the page actions, schedule and triggered runs
                  (hidden from `xl`, where they render as header chips). The
                  sections mount with the menu, so their fetches run on open. */}
              <div className="xl:hidden" data-page-header-folded>
                <PageActionMenuItems
                  pageId={view.id}
                  workspaceId={view.workspaceId}
                  onFeedback={showActionFeedback}
                />
                {view.scheduledJobs && view.scheduledJobs.length > 0 ? (
                  <ScheduleMenuSection jobs={view.scheduledJobs} />
                ) : null}
                <PageWorkflowRunsMenuSection pageId={view.id} workspaceId={view.workspaceId} />
              </div>
              <DropdownMenuItem onClick={() => onDuplicate(view.id)}>
                {t.sidebarRowDuplicate}
              </DropdownMenuItem>
              {onSaveAsTemplate ? (
                <DropdownMenuItem onClick={() => onSaveAsTemplate(view.id)}>
                  {t.saveAsTemplate}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem disabled={!docPublicUrl(docPagePath(view.workspaceId, view.id))} onClick={() => void handleCopyLink()}>
                {t.headerCopyLink}
              </DropdownMenuItem>
              {!desktopBridge() ? (
                <DropdownMenuItem disabled={!docPublicUrl(docPagePath(view.workspaceId, view.id))} onClick={handleOpenDesktop}>
                  {t.headerOpenDesktop}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={handleCopyMarkdown}>
                {t.copyAsMarkdown}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void handleExport("md")}>
                {t.exportMarkdown}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void handleExport("docx")}>
                {t.exportWord}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void handleExport("pdf")}>
                {t.exportPdf}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => importInputRef.current?.click()}>
                {t.importFile}
              </DropdownMenuItem>
              {/* "Link a recording" — the manual-link entry point (migration
                  339), demoted from an always-visible body button: only shown
                  when the page has no recording, and the picker itself mounts
                  in the doc body on demand. */}
              {onLinkRecording ? (
                <DropdownMenuItem onClick={onLinkRecording}>
                  {dict.recordings.linkTitle}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator />
              {/* Full width — a Notion-style switch ROW (label left, Switch
                  right), NOT a DropdownMenuItem: base-ui `Menu.Item` closes the
                  menu on click, but flipping a page setting should keep the menu
                  open so the page reflow is visible underneath. A plain
                  container row sidesteps the close-on-click; the Switch carries
                  the role/aria/keyboard contract. */}
              <label className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-sm select-none hover:bg-accent hover:text-accent-foreground">
                <span>{t.headerFullWidth}</span>
                <Switch
                  checked={fullWidth}
                  onCheckedChange={onToggleFullWidth}
                  aria-label={t.headerFullWidth}
                />
              </label>
              {/* Sync to brain — a switch ROW like Full width (kept open on
                  click so the toggle state is visible). Enabling it distils the
                  page's authored prose into searchable brain facts and keeps it
                  in sync as the page is edited. */}
              <label className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-sm select-none hover:bg-accent hover:text-accent-foreground">
                <span>{t.brainSync}</span>
                <Switch
                  checked={view.brainSyncEnabled}
                  onCheckedChange={(next) => void toggleBrainSync(next)}
                  aria-label={t.brainSync}
                />
              </label>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onClick={handleDelete}>
                <Trash2 aria-hidden />
                {t.sidebarRowDelete}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {view.anchorKey === "meeting-notes-folder" && <MeetingTagRulesDialog workspaceId={view.workspaceId} pageId={view.id} open={tagRulesOpen} onOpenChange={setTagRulesOpen} />}

          {/* Hidden picker for the "Import file" menu item (journey A). */}
          <input
            ref={importInputRef}
            type="file"
            accept=".docx,.md,.markdown,.txt,text/markdown,text/plain"
            className="hidden"
            onChange={handleImportPicked}
          />
        </div>
      </div>
      {error && (
        <p
          role="alert"
          aria-live="polite"
          className={cn("px-4 pb-2 text-xs text-destructive", embedded && "absolute top-full right-0 z-30 w-max max-w-[calc(100vw-2rem)] rounded-md border bg-background p-3 shadow-sm")}
        >
          {error}
        </p>
      )}
      {notice && (
        <p
          role="status"
          aria-live="polite"
          className={cn("px-4 pb-2 text-xs text-emerald-600 dark:text-emerald-400", embedded && "absolute top-full right-0 z-30 w-max max-w-[calc(100vw-2rem)] rounded-md border bg-background p-3 shadow-sm")}
        >
          {notice}
        </p>
      )}
    </div>
  );
}

/**
 * Page-clearance pill (migration 212). Shows the page's current clearance and
 * opens a picker bounded to the member's own clearance (a member can't set a
 * page above what they can see; the PATCH route enforces the same). Lowering
 * (declassify) widens read access, so it's confirmed first. `confidential`
 * renders emphasized.
 */
function ClearancePill({
  clearance,
  memberClearance,
  onChange,
  t,
}: {
  clearance: Clearance;
  memberClearance: Clearance;
  onChange: (next: Clearance) => void;
  t: ReturnType<typeof useT>["docPage"];
}) {
  const labelFor: Record<Clearance, string> = {
    public: t.clearancePublic,
    internal: t.clearanceInternal,
    confidential: t.clearanceConfidential,
  };
  const isConfidential = clearance === "confidential";

  async function pick(next: Clearance) {
    if (next === clearance) return;
    // Declassify (lowering) exposes the page to more members — confirm it.
    if (CLEARANCE_RANK[next] < CLEARANCE_RANK[clearance]) {
      const ok = await confirmDialog({
        title: t.clearanceDeclassifyTitle,
        description: format(t.clearanceDeclassifyConfirm, {
          from: labelFor[clearance],
          to: labelFor[next],
        }),
        confirmLabel: t.clearanceDeclassifyAction,
        cancelLabel: t.cancel,
        variant: "destructive",
      });
      if (!ok) return;
    }
    onChange(next);
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={t.clearancePill}
            title={t.clearancePill}
            className={`inline-flex size-11 shrink-0 items-center justify-center gap-1.5 rounded-md md:h-8 md:w-auto md:px-2 text-xs font-medium transition-colors aria-expanded:bg-muted ${
              isConfidential
                ? "bg-destructive/10 text-destructive hover:bg-destructive/15"
                : "text-muted-foreground hover:bg-muted hover:text-foreground"
            }`}
          >
            <Lock className="size-3.5" aria-hidden />
            <span className="hidden xl:inline">{labelFor[clearance]}</span>
          </button>
        }
      />
      <DropdownMenuContent>
        {CLEARANCE_ORDER.map((opt) => {
          const allowed = CLEARANCE_RANK[opt] <= CLEARANCE_RANK[memberClearance];
          return (
            <DropdownMenuItem
              key={opt}
              disabled={!allowed}
              onClick={() => {
                void pick(opt);
              }}
            >
              <Check
                className={opt === clearance ? "size-4" : "size-4 opacity-0"}
                aria-hidden
              />
              {labelFor[opt]}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

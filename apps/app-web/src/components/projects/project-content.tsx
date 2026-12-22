"use client";

/** Canonical project records and explicit fresh-chat launch. [COMP:app-web/project-content] */
import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowUpRight, BookOpen, ChevronRight, Clock3, FolderOpen, ListTodo, Search, Sparkles } from "lucide-react";
import { AssistantAvatar } from "@/components/assistant-avatar";
import { SegmentedTabs, tabPanelProps } from "@/components/organization/org-visuals";
import { Button } from "@/components/ui/button";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Skeleton } from "@/components/skeleton";
import { useT } from "@/lib/i18n/client";
import { getProjectContent, type ContextProject, type ProjectContentView } from "@/lib/api/context-scopes";
import { useCachedResource } from "@/lib/surface-cache";
import { leaseSurfaceContent, surfaceContentRemaining, useSurfaceContentRenewal } from "@/lib/offline/surface-content-cache";
import { useChatAssistantRoster } from "@/lib/chat-surface-data";
import { projectContentCacheKey } from "@/lib/surface-prefetch";
import { workspaceSearchHref } from "@/lib/workspace-search-navigation";
import { chatHandoffScope, personalChatHandoffPath, stashChatHandoff } from "@/lib/chat-handoff";
import { ProjectChatLauncher, type ProjectChatAudience } from "./project-chat-launcher";
import { BriefEntry } from "@/components/briefs/brief-entry";

export function ProjectContent({ project }: {
  project: ContextProject;
}) {
  const t = useT().contextScope;
  const copy = t.projectHome;
  const router = useRouter();
  const [view, setView] = useState<ProjectContentView>("work");
  const tabsId = useId();
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [pickedAssistant, setPickedAssistant] = useState<string | null>(null);
  // D24: a new chat in a shared Project defaults to the Project's participants.
  const shared = project.shared ?? null;
  const canShare = shared?.myRole === "owner" || shared?.myRole === "participant";
  const [audience, setAudience] = useState<ProjectChatAudience>("shared");
  const privateChat = !shared || !canShare || audience === "private";
  const roster = useChatAssistantRoster(project.workspaceId, { contextProjectId: project.id, audience: privateChat ? undefined : "workspace" });
  const assistants = roster.data ?? [];
  const requestedAssistant = pickedAssistant ?? assistants[0]?.id;
  const assistantId = assistants.find(row => row.id === requestedAssistant)?.id ?? "";
  useEffect(() => {
    const timer = setTimeout(() => { setQuery(input.trim()); setOffset(0); }, 250);
    return () => clearTimeout(timer);
  }, [input]);
  const content = useCachedResource(projectContentCacheKey(project.workspaceId, project.id, view, query, offset),
    () => leaseSurfaceContent(() => getProjectContent(project.workspaceId, project.id, view, query, offset)), {expiresInMs: surfaceContentRemaining, keepInflightOnExpiry: true});
  // Content lease (perceived-performance.md, "Content lease for protected lists").
  useSurfaceContentRenewal(content.refresh, true, content.data);
  const handoffOwner = chatHandoffScope(project.workspaceId);
  function ask(text: string) {
    if (!assistantId || project.status !== "active" || !handoffOwner || handoffOwner !== chatHandoffScope(project.workspaceId)) return;
    const requestId = stashChatHandoff({workspaceId: project.workspaceId, assistantId,
      contextProjectId: project.id, draftOnly: true, text, ts: Date.now()});
    if (requestId) router.push(personalChatHandoffPath(project.workspaceId, assistantId, requestId));
  }
  const selectedAssistant = assistants.find(row => row.id === assistantId);
  return <>
    {/* The governed Brief of a shared Project (project-briefs.md); a legacy Project has none. */}
    {shared ? <BriefEntry workspaceId={project.workspaceId} ownerKind="project" ownerId={project.id} /> : null}
    {!project.browseOnly && <section className="rounded-2xl border border-border bg-linear-to-br from-muted/80 to-card px-4 py-4 md:px-5 md:py-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-lg bg-background shadow-sm">
            {selectedAssistant ? <AssistantAvatar id={selectedAssistant.id} name={selectedAssistant.name}
              iconSeed={selectedAssistant.iconSeed ?? undefined} size="md" /> : <Sparkles className="size-5 text-muted-foreground" />}
          </span>
          <div className="min-w-0">
            <h2 className="text-base font-semibold tracking-tight">{copy.ask}</h2>
            {!shared || project.status === "archived" ? <p className="mt-0.5 text-sm text-muted-foreground">
              {project.status === "archived" ? copy.archivedChat : copy.chatHint}
            </p> : null}
          </div>
        </div>
        <SearchableSelect value={assistantId} onValueChange={setPickedAssistant}
          items={assistants.map(row => ({value: row.id, label: row.name}))}
          aria-label={t.projectDetailAssistants} placeholder={copy.chooseAssistant}
          searchPlaceholder={copy.chooseAssistant} emptyMessage={t.projectDetailEmptyAssistants}
          className="w-full bg-background max-md:min-h-11 md:w-48" disabled={project.status === "archived" || !assistants.length} />
      </div>
      {shared && project.status !== "archived" ? <div className="mt-4"><ProjectChatLauncher workspaceId={project.workspaceId} projectId={project.id}
        assistantId={assistantId} audience={audience} onAudience={setAudience} canShare={canShare} disabled={!assistantId} /></div> : null}
      {privateChat ? <div className="mt-4 grid gap-2 md:grid-cols-3">
        {[copy.next, copy.blockers, copy.changes].map(prompt => <Button key={prompt} variant="outline"
          className="h-auto max-md:min-h-11 md:min-h-10 justify-between gap-2 whitespace-normal rounded-xl px-3 py-2 text-left text-[13px] font-medium shadow-xs focus-visible:ring-2 focus-visible:ring-ring"
          disabled={!assistantId || project.status === "archived"} onClick={() => ask(`${prompt}\n\n${copy.cite}`)}>
          {prompt}<ArrowUpRight aria-hidden className="size-3.5 text-muted-foreground" />
        </Button>)}
      </div> : null}
    </section>}
    <section aria-label={t.projectDetailOverview} className="min-w-0">
      <h2 className="text-lg font-semibold tracking-tight">{t.projectDetailOverview}</h2>
      <div className="my-3 flex flex-wrap items-center justify-between gap-2 max-md:[&_button]:min-h-11">
        <SegmentedTabs<ProjectContentView> idPrefix={tabsId} value={view} label={t.projectDetailOverview}
          onChange={tab => { setView(tab); setOffset(0); }}
          items={[
            { value: "work", label: copy.work, icon: ListTodo },
            { value: "knowledge", label: copy.knowledge, icon: BookOpen },
            { value: "recent", label: copy.recent, icon: Clock3 },
          ]} />
        <label className="relative w-full md:w-56">
          <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <input type="search" value={input} onChange={event => setInput(event.target.value)} maxLength={200}
            aria-label={copy.search} placeholder={copy.search}
            className="h-11 w-full rounded-lg border border-border bg-background pl-9 pr-3 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring md:h-9 md:text-sm" />
        </label>
      </div>
      <div {...tabPanelProps(tabsId, view)} tabIndex={0} className="rounded-xl focus-visible:outline-ring">
        {view === "recent" ? <p className="mb-3 text-sm text-muted-foreground">{copy.recentHint}</p> : null}
        {content.error ? <div role="alert" className="rounded-xl border border-border p-4">
          <p>{t.loadFailed}</p><Button variant="outline" className="mt-2" onClick={() => void content.refresh()}>{t.retryProjects}</Button>
        </div> : content.loading && !content.data ? <div aria-busy="true" className="space-y-2">
          {[0,1,2].map(i => <Skeleton key={i} className="h-14 w-full rounded-lg" />)}
        </div> : content.data?.items.length ? <ul className="divide-y divide-border rounded-xl border border-border bg-card">
          {content.data.items.map(item => <li key={item.key}>
            <Link href={workspaceSearchHref(project.workspaceId, item.target)}
              className="flex min-w-0 items-center gap-3 rounded-lg px-4 py-3 transition-colors hover:bg-muted/50 focus-visible:outline-ring">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <span className="min-w-0 break-words text-sm font-medium">{item.title || copy.untitled}</span>
                  {item.kind === "tasks" && item.status && item.status in copy.statuses ?
                    <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{copy.statuses[item.status as keyof typeof copy.statuses]}</span> : null}
                </div>
                {item.snippet ? <p className="mt-0.5 line-clamp-2 break-words text-sm text-muted-foreground">{item.snippet}</p> : null}
                <div className="mt-1 flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                  <span>{copy.kinds[item.kind as keyof typeof copy.kinds] ?? copy.work}</span>
                  {item.updatedAt ? <time dateTime={item.updatedAt}>{new Date(item.updatedAt).toLocaleDateString()}</time> : null}
                </div>
              </div>
              <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            </Link>
          </li>)}
        </ul> : <div className="flex flex-col items-center rounded-xl bg-muted/40 px-4 py-6 text-center">
          <span aria-hidden className="mb-2 grid size-9 place-items-center rounded-xl border border-border bg-background text-muted-foreground">
            {query ? <Search className="size-4" /> : <FolderOpen className="size-4" />}
          </span>
          <p className="text-sm font-medium">{query ? copy.noMatches : copy.emptyView[view]}</p>
          {query ? <Button variant="link" onClick={() => setInput("")}>{copy.clearSearch}</Button>
            : <p className="mt-1 max-w-md text-xs leading-relaxed text-muted-foreground">{copy.attachHint}</p>}
        </div>}
        {offset > 0 || (!content.error && content.data?.nextOffset != null) ? <div className="mt-3 flex gap-3">
          {offset > 0 ? <Button variant="outline" onClick={() => setOffset(Math.max(0, offset-30))}>{copy.previous}</Button> : null}
          {!content.error && content.data?.nextOffset != null ? <Button variant="outline" className="ml-auto" onClick={() => setOffset(content.data!.nextOffset!)}>{copy.more}</Button> : null}
        </div> : null}
      </div>
    </section>
  </>;
}

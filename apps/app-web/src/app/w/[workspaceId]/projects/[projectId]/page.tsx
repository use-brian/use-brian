"use client";

import { ChevronDown, FolderKanban, SlidersHorizontal } from "lucide-react";
import { DepartmentProjectRosterPanel } from "@/components/projects/department-project-roster-panel";
import { ProjectRosterSection } from "@/components/projects/project-roster-section";
import { toneFill, toneFor } from "@/components/organization/org-visuals";
import { ProjectContent } from "@/components/projects/project-content";
import { ProjectAccessPanel } from "@/components/projects/project-access-panel";
import { ProjectHarness } from "@/components/projects/project-harness";
import { publicRuntimeConfig } from "@/lib/runtime-public-config";
/**
 * Project home with canonical records and a fresh contextual chat. [COMP:app-web/project-detail]
 *
 * Paints from the surface cache (instant-navigation contract N1): the
 * project row + the workspace member roster load in parallel under
 * `project:<wid>:<viewer>:<projectId>`, and the assistant list rides the
 * shared `assistants:<wid>` slot Studio reads (N7: two hooks, no waterfall).
 * A revisit renders the last-known page on its first frame; a cold entry
 * paints a geometry-matched skeleton, never a sentence (N4). No spine
 * primitive names a project, so mount / visibility revalidation and the
 * `refresh()` each mutation awaits keep it current. The edit drafts seed once
 * per project id and are never clobbered by a revalidation (editable-draft
 * rule).
 */
import { use, useEffect, useState } from "react";
import { BackButton } from "@/components/ui/back-button";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/skeleton";
import { useT } from "@/lib/i18n/client";
import { authFetch } from "@/lib/auth-fetch";
import { useWorkspaceContext } from "@/lib/workspace-context";
import { markSurfaceCacheStale, mutateSurfaceCache, useCachedResource } from "@/lib/surface-cache";
import { leaseSurfaceContent, surfaceContentRemaining, useSurfaceContentRenewal } from "@/lib/offline/surface-content-cache";
import { assistantsCacheKey, projectDetailCacheKey, projectSharedCapabilityCacheKey } from "@/lib/surface-prefetch";
import { listAssistants, type StudioAssistantSummary } from "@/lib/api/studio";
import {
  getContextProject,
  getProjectSharedCapability,
  type ProjectRoster,
  setContextProjectAssistant,
  setContextProjectMember,
  updateContextProject,
  type ContextProject,
} from "@/lib/api/context-scopes";
import { useLeasedResource } from "@/lib/offline/surface-content-cache";

const API_URL = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";
type Member = { userId: string; userName?: string | null; email?: string | null };
type Assistant = Pick<StudioAssistantSummary, "id" | "name" | "kind" | "iconSeed">;
type ProjectBundle = { project: ContextProject; members: Member[] | null };
const SETTINGS_FIELD_CLASS = "w-full min-w-0 rounded-lg border border-border bg-background px-3 py-2 text-[16px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring md:text-sm";

/** The project row and the member roster it is checked against, in parallel. */
async function fetchProjectBundle(workspaceId: string, projectId: string): Promise<ProjectBundle> {
  const [project, workspace] = await Promise.all([
    getContextProject(workspaceId, projectId),
    authFetch(`${API_URL}/api/workspaces/${workspaceId}`).then(response => response.ok ? response.json() : null).catch(() => null),
  ]);
  return { project, members: (workspace as { members?: Member[] } | null)?.members ?? null };
}

const pageFrame = "mx-auto w-full max-w-5xl space-y-7 px-4 pb-24 pt-4 md:space-y-8 md:px-8 md:pt-6 lg:px-10";
const NO_ASSISTANTS: Assistant[] = [];

export default function ProjectDetailPage({
  params,
}: {
  params: Promise<{ workspaceId: string; projectId: string }>;
}) {
  const { workspaceId, projectId } = use(params);
  const t = useT().contextScope;
  const { role, me } = useWorkspaceContext();
  const canManage = role === "owner" || role === "admin";
  const capability = useCachedResource(projectSharedCapabilityCacheKey(workspaceId), () => getProjectSharedCapability(workspaceId));
  const bundleKey = projectDetailCacheKey(workspaceId, projectId);
  // Content lease: protected counts and previews expire with the viewer's authority.
  const bundle = useCachedResource<ProjectBundle>(bundleKey, () => leaseSurfaceContent(() => fetchProjectBundle(workspaceId, projectId)), { expiresInMs: surfaceContentRemaining, keepInflightOnExpiry: true });
  useSurfaceContentRenewal(bundle.refresh, true, bundle.data);
  const assistantList = useLeasedResource(assistantsCacheKey(workspaceId), () => listAssistants(workspaceId));
  const { refresh: refreshBundle } = bundle;
  const project = bundle.data?.project ?? null;
  const members = bundle.data?.members ?? [];
  const assistants: Assistant[] = assistantList.data ?? NO_ASSISTANTS;
  // A shared Project carries its roster (project-shared-spaces.md); its owners
  // govern it, not the workspace admin role.
  const roster = (project?.shared ?? null) as ProjectRoster | null;
  const canEditDetails = !project?.browseOnly && (roster ? roster.myRole === "owner" : canManage);
  const [error, setError] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editIcon, setEditIcon] = useState("");
  // Which project the drafts were seeded from: a revalidated row never
  // overwrites what the user is typing; a different project reseeds.
  const [draftFor, setDraftFor] = useState<string | null>(null);

  useEffect(() => {
    if (!project || draftFor === project.id) return;
    setDraftFor(project.id);
    setEditName(project.name);
    setEditDescription(project.description ?? "");
    setEditIcon(project.icon ?? "");
  }, [project, draftFor]);

  async function setAssignment(kind: "people" | "assistants", id: string, checked: boolean) {
    if (!project || !canManage || roster) return;
    const update = kind === "people" ? setContextProjectMember : setContextProjectAssistant;
    await update(workspaceId, project.id, id, checked);
    function confirmed(snapshot: ProjectBundle | undefined) {
      if (!snapshot) return false;
      const assigned = kind === "people"
        ? snapshot.project.members?.some(member => member.userId === id)
        : snapshot.project.assistantIds?.includes(id);
      return Boolean(assigned) === checked;
    }
    // A refresh can join a read started before this write (for example, in the other group).
    // Re-read once if needed, without submitting the assignment again.
    if (confirmed(await refreshBundle())) return;
    if (!confirmed(await refreshBundle())) throw new Error(t.projectRosterReadFailed);
  }

  async function saveDetails() {
    if (!project || !editName.trim()) return;
    setError(null);
    try {
      const updated = await updateContextProject(workspaceId, project.id, {
        name: editName.trim(),
        description: editDescription.trim() || null,
        icon: editIcon.trim() || null,
      });
      markSurfaceCacheStale(`projects:${workspaceId}`);
      // The user's own write: patch the cached row so the next visit paints
      // the post-edit name, never the pre-edit one.
      mutateSurfaceCache<ProjectBundle>(bundleKey, (previous) => ({
        ...previous,
        project: { ...previous.project, ...updated },
      }));
    } catch (cause) { setError(cause instanceof Error ? cause.message : t.updateFailed); }
  }

  if (!project) {
    if (bundle.loading) {
      return (
        <div aria-busy="true" data-testid="project-skeleton" className="h-full w-full overflow-y-auto">
          <div className={pageFrame}>
            <header className="space-y-4">
              <BackButton href={`/w/${workspaceId}/projects`} label={t.projectDetailBack} className="max-md:min-h-11" />
              <div className="flex items-center gap-4">
                <Skeleton className="size-14 shrink-0 rounded-2xl" />
                <div className="min-w-0 flex-1 space-y-2">
                  <Skeleton className="h-7 w-52 max-w-full" />
                  <Skeleton className="h-4 w-72 max-w-full" />
                </div>
              </div>
            </header>
            <Skeleton className="h-64 w-full rounded-2xl md:h-36" />
            <div className="space-y-4">
              <Skeleton className="h-9 w-64 max-w-full rounded-lg" />
              <Skeleton className="h-36 w-full rounded-xl" />
            </div>
          </div>
        </div>
      );
    }
    return <div className="p-6"><BackButton href={`/w/${workspaceId}/projects`} label={t.projectDetailBack} />
      <p role={bundle.error ? "alert" : undefined} className="mt-8 text-sm text-muted-foreground">{bundle.error ? t.loadFailed : t.projectDetailNotFound}</p>
      {bundle.error ? <Button className="mt-3" variant="outline" onClick={() => void refreshBundle()}>{t.retryProjects}</Button> : null}
    </div>;
  }

  const assistantById = new Map(assistants.map(assistant => [assistant.id, assistant]));

  return (
    <div className="h-full w-full overflow-y-auto">
      <div className={pageFrame}>
        <header className="space-y-4">
          <BackButton href={`/w/${workspaceId}/projects`} label={t.projectDetailBack} className="max-md:min-h-11" />
          <div className="flex items-start gap-4">
            <span aria-hidden style={toneFill(toneFor(project.id))}
              className="grid size-14 shrink-0 place-items-center overflow-hidden rounded-2xl text-3xl">
              {project.icon || <FolderKanban className="size-7" strokeWidth={1.6} />}
            </span>
            <div className="min-w-0 flex-1 self-center">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <h1 className="min-w-0 break-words text-2xl font-semibold tracking-tight md:text-3xl">{project.departmentName ? `${project.departmentName} / ${project.name}` : project.name}</h1>
                {!project.browseOnly && <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                  <span aria-hidden className={project.status === "active" ? "size-1.5 rounded-full bg-(--doc-color-green)" : "size-1.5 rounded-full bg-current"} />
                  {project.status === "active" ? t.active : t.archived}
                </span>}
              </div>
              {project.description ? <p className="mt-1.5 max-w-prose whitespace-pre-wrap break-words text-sm leading-relaxed text-muted-foreground">
                {project.description}
              </p> : null}
            </div>
          </div>
        </header>

        <ProjectContent key={project.id} project={project} />

        {project.browseOnly && <DepartmentProjectRosterPanel key={`${workspaceId}:${project.id}:${me.id}`}
          workspaceId={workspaceId} projectId={project.id} />}

        {!project.browseOnly && roster ? <ProjectHarness key={`${workspaceId}:${project.id}:${me.id}`} workspaceId={workspaceId} projectId={project.id}
          viewerId={me.id} owner={roster.myRole === "owner"}
          participant={roster.myRole === "owner" || roster.myRole === "participant"}
          archived={project.status === "archived" || roster.status !== "active"} /> : null}

        {!project.browseOnly && <ProjectAccessPanel workspaceId={workspaceId} projectId={project.id} roster={roster}
          people={members.map(member => ({ userId: member.userId, name: member.userName ?? member.email ?? member.userId }))}
          assistants={assistants.map(assistant => ({ id: assistant.id, name: assistant.name, kind: assistant.kind ?? null }))}
          meId={me.id} workspaceRole={role} sharedEnabled={capability.data?.enabled === true}
          onChanged={() => { markSurfaceCacheStale(`projects:${workspaceId}`); return refreshBundle(); }} />}

        {!project.browseOnly && !roster && (
          <div key={`${workspaceId}:${project.id}:${me.id}`} className="grid divide-y divide-border rounded-xl border border-border bg-card md:grid-cols-2 md:divide-x md:divide-y-0">
            <ProjectRosterSection kind="people" canAdd={project.status === "active"}
              assigned={(project.members ?? []).map(member => ({ id: member.userId, name: member.name ?? member.email ?? member.userId, projectRole: member.role }))}
              candidates={bundle.data?.members?.map(member => ({ id: member.userId, name: member.userName ?? member.email ?? member.userId,
                hint: member.userName && member.userName !== member.email ? member.email : undefined })) ?? null}
              onAssign={canManage ? (id, checked) => setAssignment("people", id, checked) : undefined}
              onRetry={() => void refreshBundle()} />
            <ProjectRosterSection kind="assistants" canAdd={project.status === "active"}
              assigned={(project.assistantIds ?? []).map(id => assistantById.get(id) ?? { id, name: id })}
              candidates={assistantList.data ?? (assistantList.error ? null : undefined)}
              onAssign={canManage ? (id, checked) => setAssignment("assistants", id, checked) : undefined}
              onRetry={() => void assistantList.refresh()} />
          </div>
        )}
        {canEditDetails && project.status === "active" ? (
          <details className="group rounded-xl border border-border bg-card">
            <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-11 [&::-webkit-details-marker]:hidden">
              <SlidersHorizontal aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              {t.projectSettings}
              <ChevronDown aria-hidden className="ml-auto size-4 shrink-0 text-muted-foreground motion-safe:transition-transform group-open:rotate-180" />
            </summary>
            <form className="grid gap-4 border-t border-border p-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,12rem)]" onSubmit={(event) => {
              event.preventDefault();
              void saveDetails();
            }}>
              <label className="grid min-w-0 gap-1.5 text-sm font-medium">
                {t.projectNameLabel}
                <input value={editName} onChange={(event) => setEditName(event.target.value)}
                  className={`min-h-11 md:min-h-9 ${SETTINGS_FIELD_CLASS}`} />
              </label>
              <label className="grid min-w-0 gap-1.5 text-sm font-medium">
                {t.projectIconLabel}
                <input value={editIcon} onChange={(event) => setEditIcon(event.target.value)} placeholder={t.projectIconPlaceholder}
                  className={`min-h-11 md:min-h-9 ${SETTINGS_FIELD_CLASS}`} />
              </label>
              <label className="grid min-w-0 gap-1.5 text-sm font-medium sm:col-span-2">
                {t.projectDescriptionLabel}
                <textarea rows={3} value={editDescription} onChange={(event) => setEditDescription(event.target.value)}
                  className={`resize-y ${SETTINGS_FIELD_CLASS}`} />
              </label>
              <Button type="submit" className="justify-self-start max-md:min-h-11" disabled={!editName.trim()}>
                {t.saveProjectDetails}
              </Button>
            </form>
          </details>
        ) : null}

        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      </div>
    </div>
  );
}

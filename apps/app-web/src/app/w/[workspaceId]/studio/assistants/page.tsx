"use client";

/**
 * Studio -> Assistants (app-web) — master-detail.
 *
 * Ported from `apps/web/src/app/(app)/studio/assistants/page.tsx`
 * (app consolidation §9 #5). The rail lists assistants available to the member in the active
 * workspace (this surface is already workspace-scoped via the route) and
 * offers a "New assistant" create modal. The right pane embeds
 * `<AssistantDetail>` for the selected assistant. Selection lives in the
 * `?assistant=` query param so the detail (and its tabs) stay deep-linkable.
 *
 * app-web deltas vs apps/web:
 *   - `activeId` comes from the app-web `useWorkspaces()` adapter, which
 *     is route-derived (`/w/[workspaceId]`), not a localStorage singleton.
 *   - Selection links are workspace-scoped (`/w/[workspaceId]/studio/...`).
 *
 * Rendered inside the Studio full-page layout
 * (apps/app-web/src/app/w/[workspaceId]/studio/layout.tsx), NOT the doc
 * three-column page shell (consolidation §9 #5).
 *
 * [COMP:app-web/studio-assistants]
 */

import { Suspense, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams, useParams } from "next/navigation";
import { useT } from "@/lib/i18n/client";
import { useWorkspaces } from "@/contexts/workspace-context";
import { type StudioAssistantSummary } from "@/lib/api/studio";
import { AssistantAvatar } from "@/components/assistant-avatar";
import { AssistantDetail, type AssistantSeed } from "@/components/studio/assistant-detail";
import { SensitivityBadge, type Sensitivity } from "@/components/sensitivity-badge";
import { BackButton } from "@/components/ui/back-button";
import { RailSurfaceSkeleton } from "@/components/chrome/surface-skeleton";
import { cn } from "@/lib/utils";
import { EmptyChatAssistants } from "@/components/chat-app/empty-chat-assistants";
import { useWorkspaceContext } from "@/lib/workspace-context";
import { CreateAssistantModal } from "./create-assistant-modal";
import { useAssistantsData } from "./use-assistants-data";

/**
 * The rail row as the detail's first-frame header. The list endpoint types
 * `clearance` / `iconSeed` loosely (`string | null`); the header wants the
 * narrowed shape, so normalise here rather than widening the header type.
 */
function seedFor(row: StudioAssistantSummary | undefined): AssistantSeed | null {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    workspaceId: row.workspaceId,
    role: row.role,
    iconSeed: row.iconSeed ?? undefined,
    clearance: (row.clearance ?? undefined) as Sensitivity | undefined,
  };
}

export default function StudioAssistantsPage() {
  return (
    <Suspense fallback={<RailSurfaceSkeleton chrome={false} padded={false} />}>
      <StudioAssistants />
    </Suspense>
  );
}

function StudioAssistants() {
  const t = useT();
  const router = useRouter();
  const searchParams = useSearchParams();
  const params = useParams<{ workspaceId: string }>();
  const routeWs = params?.workspaceId ?? "";
  const { activeId } = useWorkspaces();
  const workspace = useWorkspaceContext();
  const canCreate = workspace.membershipConfirmed !== false && workspace.workspaceId === activeId && (workspace.role === "owner" || workspace.role === "admin");
  // The rail reads the workspace's cached assistant list (instant-navigation
  // N1). Detail edits write through the same viewer-scoped key.
  const { assistants, error: loadError, refresh, update } = useAssistantsData(activeId);
  const [showCreate, setShowCreate] = useState(false);
  // Phone single-pane (responsive contract M1 / M5): below `md` the rail and
  // the detail are two screens. A deep link (`?assistant=`) lands on the
  // detail; otherwise the rail shows first and a tapped row opens the
  // detail, with Back returning to the rail. Inert on `md+`.
  const [detailOpen, setDetailOpen] = useState(() => !!searchParams.get("assistant"));
  const detailRef = useRef<HTMLDivElement>(null);

  const assistantHref = (id: string) =>
    `/w/${routeWs}/studio/assistants?assistant=${encodeURIComponent(id)}`;

  function revealDetail() {
    setDetailOpen(true);
    // On `md+` the detail renders beside a rail that can outgrow the
    // viewport, so bring the pane into view as well.
    requestAnimationFrame(() => {
      detailRef.current?.scrollIntoView({ block: "start" });
    });
  }

  function handleCreated(created: StudioAssistantSummary) {
    setShowCreate(false);
    void refresh();
    router.push(assistantHref(created.id));
    revealDetail();
  }

  // The rail is scoped to `activeId`. When the detail's Settings tab moves an
  // assistant into a different workspace (or out of any workspace), drop it
  // from the rail immediately.
  function handleAssistantWorkspaceChanged(
    assistantId: string,
    workspaceId: string | null,
  ) {
    if (workspaceId === activeId) return;
    update((prev) => prev.filter((a) => a.id !== assistantId));
  }

  if (!activeId || assistants === null || (assistants.length === 0 && loadError)) {
    // Cold: nothing cached for this workspace yet. A failed first load says
    // so; otherwise the rail skeleton holds the geometry (N4), never a
    // "Loading..." sentence.
    if (loadError) {
      return (
        <div className="text-sm text-muted-foreground border border-border rounded-md p-4">
          {t.studioPage.assistants.loadError}
        </div>
      );
    }
    return <RailSurfaceSkeleton chrome={false} padded={false} />;
  }

  // Selection: requested id if it resolves, else the first assistant.
  const requestedId = searchParams.get("assistant");
  const missingTarget = !!searchParams.get("connectorInstanceId") && !assistants.some(a => a.id === requestedId);
  const selectedId =
    !missingTarget && assistants.length > 0
      ? (assistants.find((a) => a.id === requestedId)?.id ?? assistants[0].id)
      : null;

  return (
    <>
      {assistants.length === 0 ? (
        <div className="max-w-md border border-border rounded-md p-6 text-center space-y-3">
          <p className="text-sm text-muted-foreground">
            {t.studioPage.assistants.empty}
          </p>
          <EmptyChatAssistants key={activeId} workspaceId={activeId} onCreated={handleCreated} />
        </div>
      ) : (
        <div className="flex flex-col md:flex-row gap-6">
          <aside
            className={cn(
              "w-full md:w-56 shrink-0 self-start",
              detailOpen && "max-md:hidden",
            )}
          >
            <h2 className="px-1 mb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
              {t.studioPage.sections.assistants}
            </h2>
            <ul className="flex flex-col gap-0.5">
              {assistants.map((a) => (
                <li key={a.id}>
                  <Link
                    href={assistantHref(a.id)}
                    onClick={() => setDetailOpen(true)}
                    aria-current={a.id === selectedId ? "page" : undefined}
                    className={cn(
                      "flex items-center gap-2 px-2 py-2.5 md:py-1.5 rounded text-sm transition-colors",
                      a.id === selectedId
                        ? "bg-muted font-medium"
                        : "text-muted-foreground hover:text-foreground hover:bg-muted",
                    )}
                  >
                    <AssistantAvatar
                      id={a.id}
                      name={a.name}
                      iconSeed={a.iconSeed ?? undefined}
                      size="sm"
                    />
                    <span className="flex-1 truncate min-w-0">{a.name}</span>
                    {a.clearance && (
                      <SensitivityBadge
                        tier={a.clearance as Sensitivity}
                        size="xs"
                      />
                    )}
                  </Link>
                </li>
              ))}
              {canCreate && <li>
                <button
                  type="button"
                  onClick={() => setShowCreate(true)}
                  className="w-full inline-flex items-center gap-2 px-2 py-1.5 rounded text-sm text-primary hover:bg-muted transition-colors"
                >
                  <span aria-hidden>+</span>
                  <span>{t.studioPage.assistants.newCta}</span>
                </button>
              </li>}
            </ul>
          </aside>

          <div
            ref={detailRef}
            className={cn("flex-1 min-w-0", !detailOpen && "max-md:hidden")}
          >
            {missingTarget && <div role="status" className="space-y-2 text-sm text-muted-foreground">
              <p>{t.attendedSourceSetup.connectionUnavailable}</p>
              <BackButton className="min-h-8 max-sm:min-h-11 md:hidden" label={t.studioPage.assistants.backToList} onClick={() => setDetailOpen(false)} />
            </div>}
            {selectedId && (
              <>
                <div className="mb-3 md:hidden">
                  <BackButton
                    label={t.studioPage.assistants.backToList}
                    onClick={() => setDetailOpen(false)}
                    className="min-h-8 max-sm:min-h-11"
                  />
                </div>
                <AssistantDetail
                  key={selectedId}
                  id={selectedId}
                  workspaceId={activeId}
                  seed={seedFor(assistants.find((a) => a.id === selectedId))}
                  onWorkspaceChanged={handleAssistantWorkspaceChanged}
                />
              </>
            )}
          </div>
        </div>
      )}

      {showCreate && canCreate && (
        <CreateAssistantModal
          workspaceId={activeId}
          initialClearance={workspace.clearance === "public" ? "public" : "internal"}
          onClose={() => setShowCreate(false)}
          onCreated={handleCreated}
        />
      )}
    </>
  );
}

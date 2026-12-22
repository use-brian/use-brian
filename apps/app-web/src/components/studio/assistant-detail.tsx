"use client";

import { HOME_APP_TOOL_CONFIG } from "@use-brian/shared";
import {useDepartmentChange,DepartmentChangeFeedback} from "@/components/workspace-access/use-department-change";
import { HomeAppToolSettings } from "./home-app-tool-settings";

import { publicRuntimeConfig } from "@/lib/runtime-public-config";
import { useState, useEffect, useRef, useCallback } from "react";
import Link from "next/link";
import { useRouter, useSearchParams, useParams } from "next/navigation";
import { authFetch } from "@/lib/auth-fetch";
import { ScrollableNav } from "@/components/scrollable-nav";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { useOptionalWorkspaceContext } from "@/lib/workspace-context";
import { ORGANIZATION_CHANGED_EVENT } from "@/lib/api/workspace-access";
import { WORKSPACE_IDENTITY_REFRESH_EVENT } from "@/lib/workspace-identity-events";
import { useWorkspaces } from "@/contexts/workspace-context";
import { AssistantAvatar } from "@/components/assistant-avatar";
import { readAssistantDirectory, type StudioAssistantSummary } from "@/lib/api/studio";
import { SURFACE_CONTENT_LEASE_MS, useLeasedResource } from "@/lib/offline/surface-content-cache";
import { Skeleton } from "@/components/skeleton";
import { cn } from "@/lib/utils";
import { mutateSurfaceCache, readSurfaceCache, seedSurfaceCache, SurfaceCacheEvictionError, useCachedResource } from "@/lib/surface-cache";
import { assistantsCacheKey, assistantDetailCacheKey, assistantSettingsCacheKey } from "@/lib/surface-prefetch";
import { KnowledgeTab } from "@/components/knowledge-tab";
import { ApiKeysTab } from "@/components/api-keys-tab";
import { SensitivityBadge, type Sensitivity } from "@/components/sensitivity-badge";
import { ConnectorIcon } from "@/components/connectors/connector-icon";
import { type ToolPolicy } from "@/components/connectors/connector-tool-list";
import { ConnectorToolGovernance } from "@/components/connectors/connector-tool-governance";
import { useT } from "@/lib/i18n/client";
import { deploymentCapabilities } from "@/lib/edition";
import type { Dictionary } from "@/lib/i18n";
import { format } from "@/lib/i18n";
import { ModelTierRow, isModelAlias, type ModelAlias } from "@/components/studio/model-tier-row";
import { BrowserIdentitiesPanel } from "@/components/studio/browser-identities-panel";
import { AssistantContextSettings } from "@/components/context/assistant-context-settings";

/**
 * Assistant detail (app-web) — the tabbed editor for one assistant.
 *
 * Ported from `apps/web/src/components/studio/assistant-detail.tsx`
 * (app consolidation §9 #5). Rendered inline by the Studio -> Assistants
 * master-detail page
 * (apps/app-web/src/app/w/[workspaceId]/studio/assistants/page.tsx).
 * Takes the assistant `id` as a prop; the parent owns selection + the rail.
 *
 * Tab consolidation:
 *   Brain     = memory + knowledge
 *   Tools     = connectors + browser identities + skills
 *   Api       = programmatic API keys + public chat link
 *   Settings  = name, charter (mission / audience / success / instructions), team, cost, delete
 * (The Network tab was removed 2026-07-24 with the assistant_modes /
 * sharing teardown; deep links to `?tab=network` fall through to "brain".)
 *
 * Channels are workspace-owned and live entirely on Studio -> Channels;
 * there is no per-assistant channels surface here.
 *
 * app-web deltas vs apps/web:
 *   - Routes are workspace-scoped: in-app links to Studio sub-sections and
 *     Brain go through `/w/[workspaceId]/...`, derived from `useParams`.
 *   - All else (data fetches, tab structure, optimistic cache writes) is a
 *     faithful copy.
 *
 * [COMP:app-web/assistant-detail] — see docs/architecture/features/assistant-detail-page.md
 */

type Tab = "brain" | "tools" | "api" | "settings";

function buildTabs(t: Dictionary): { id: Tab; label: string }[] {
  return [
    { id: "brain", label: t.manage.tabs.brain },
    { id: "tools", label: t.manage.tabs.tools },
    { id: "api", label: t.manage.tabs.api },
    { id: "settings", label: t.manage.tabs.settings },
  ];
}

/** The header row of one assistant - what the pane paints above its tabs. */
export type AssistantHeader = {
  id: string;
  name: string;
  role: string;
  iconSeed?: number;
  workspaceId?: string | null;
  clearance?: Sensitivity;
  kind?: "standard" | "app" | "primary";
};

/** What the Studio rail already knows about a row - enough to paint the header. */
export type AssistantSeed = Pick<AssistantHeader, "id" | "name"> &
  Partial<Omit<AssistantHeader, "id" | "name">>;

export type AssistantDetailSnapshot = {
  assistant: AssistantHeader;
  workspaceName: string | null;
  /** The caller's role on the assistant's workspace (gates the clearance editor). */
  workspaceRole: string | null;
};

/**
 * The member-visible directory read (`GET /api/assistants`),
 * narrowed to the one row this pane shows, plus that row's workspace name and
 * the caller's role there - fetched in the SAME fetcher (a data dependency on
 * the row's workspace id, not an effect waterfall; N7).
 *
 * The roster read returns every row, so when `cacheWorkspaceId` is given the
 * siblings in that workspace are seeded into their own detail keys from the
 * same response. Selecting another rail row then paints the full header
 * (workspace badge, role-gated clearance picker, Settings edit rights) on the
 * first frame instead of a role-less seed that re-renders when its own fetch
 * lands - the flash this pane used to show on every row switch.
 */
export async function fetchAssistantDetail(
  id: string,
  cacheWorkspaceId?: string | null,
): Promise<AssistantDetailSnapshot> {
  const key = cacheWorkspaceId ? assistantDetailCacheKey(cacheWorkspaceId, id) : null;
  const owner = readSurfaceCache(key);
  const deadline = performance.now() + SURFACE_CONTENT_LEASE_MS;
  const search = cacheWorkspaceId ? `?workspaceId=${encodeURIComponent(cacheWorkspaceId)}` : "";
  const res = await authFetch(`${API_URL}/api/assistants${search}`);
  if (!res.ok) {
    const error = new Error(`assistants ${res.status}`);
    if ([401, 403, 404].includes(res.status)) throw new SurfaceCacheEvictionError(error);
    throw error;
  }
  const rows = readAssistantDirectory<AssistantHeader>(await res.json());
  const match = rows.find(a => a.id === id && (!cacheWorkspaceId || a.workspaceId === cacheWorkspaceId));
  if (!match) throw new SurfaceCacheEvictionError(new Error("Assistant unavailable"));
  let workspaceName: string | null = null;
  let workspaceRole: string | null = null;
  if (match.workspaceId) {
    try {
      const w = await authFetch(`${API_URL}/api/workspaces/${match.workspaceId}`);
      if ([401, 403, 404].includes(w.status)) throw new SurfaceCacheEvictionError(new Error("Workspace unavailable"));
      if (w.ok) {
        const wsp = (await w.json()) as { name?: string; role?: string } | null;
        workspaceName = wsp?.name ?? null;
        workspaceRole = wsp?.role ?? null;
      }
    } catch (error) {
      if (error instanceof SurfaceCacheEvictionError) throw error;
      // The header still renders; only the workspace badge and the role
      // gate wait for the next revalidation.
    }
  }
  if (cacheWorkspaceId && assistantDetailCacheKey(cacheWorkspaceId, id) === key && readSurfaceCache(key) === owner) {
    for (const row of rows) {
      if (row.id === id || row.workspaceId !== cacheWorkspaceId) continue;
      seedSurfaceCache<AssistantDetailSnapshot>(
        assistantDetailCacheKey(cacheWorkspaceId, row.id),
        { assistant: row, workspaceName, workspaceRole },
        { expiresInMs: () => deadline - performance.now() },
      );
    }
  }
  return { assistant: match, workspaceName, workspaceRole };
}

export function AssistantDetail({
  id,
  workspaceId,
  seed,
  onWorkspaceChanged,
}: {
  id: string;
  /**
   * The workspace the Studio rail is scoped to. Keys the cached header
   * (`assistantDetailCacheKey`); without it the pane only renders an authorized seed.
   */
  workspaceId?: string | null;
  /** The rail row for `id`, so the header paints before the fetch lands. */
  seed?: AssistantSeed | null;
  // Fired when the assistant's workspace association changes (adopt /
  // remove from workspace via the Settings tab). The studio rail is
  // workspace-scoped, so it uses this to drop the row when the assistant
  // leaves the active workspace.
  onWorkspaceChanged?: (assistantId: string, workspaceId: string | null) => void;
}) {
  const t = useT();
  const TABS = buildTabs(t);
  const searchParams = useSearchParams();

  const VALID_TABS = ["brain", "tools", "api", "settings"];
  // One remembered tab for the whole rail, not one per assistant: walking
  // the rail on Settings stays on Settings. A per-assistant memory made the
  // pane jump between tabs on every row switch.
  const TAB_CACHE_KEY = "assistant-detail-tab";

  const [tab, setTabRaw] = useState<Tab>(() => {
    // Priority: URL param > localStorage > default
    const t = searchParams.get("tab");
    if (t === "connectors") return "tools";
    if (t && VALID_TABS.includes(t)) return t as Tab;
    if (typeof window !== "undefined") {
      try {
        const cached = localStorage.getItem(TAB_CACHE_KEY);
        if (cached && VALID_TABS.includes(cached)) return cached as Tab;
      } catch {}
    }
    return "brain";
  });

  function setTab(t: Tab) {
    setTabRaw(t);
    try { localStorage.setItem(TAB_CACHE_KEY, t); } catch {}
  }
  // The header reads the assistant's cached key (instant-navigation N1). The
  // rail row the page already holds (`seed`)
  // paints name / icon / clearance on the FIRST frame while the roster read
  // lands, so selecting a row never blanks the pane. Optimistic edits made
  // before that read lands (clearance, icon, rename) sit in `pending` until
  // there is a cached row to patch.
  const detailKey = workspaceId ? assistantDetailCacheKey(workspaceId, id) : null;
  const detail = useLeasedResource<AssistantDetailSnapshot>(detailKey, () =>
    fetchAssistantDetail(id, workspaceId),
  );
  const [pending, setPending] = useState<Partial<AssistantHeader>>({});
  const assistant: AssistantHeader | null = detail.data?.assistant ??
    (seed && !detail.error ? { role: "", ...seed, ...pending } : null);
  // The rail seed carries no role. Tab bodies gate edit rights on it, so
  // mounting them role-less painted a disabled form that re-enabled (and
  // grew a Save button) a beat later. Hold a skeleton until the role is known.
  const viewer = useOptionalWorkspaceContext();
  const roleKnown = !!detail.data || !!assistant?.role;
  const { workspaces } = useWorkspaces();
  const directoryKey = workspaceId ? assistantsCacheKey(workspaceId) : null;
  const patchAssistant = useCallback(
    (patch: Partial<AssistantHeader>) => {
      mutateSurfaceCache<StudioAssistantSummary[]>(directoryKey, rows => rows.map(row =>
        row.id === id ? { ...row, ...patch, workspaceId: row.workspaceId } : row));
      setPending((prev) => ({ ...prev, ...patch }));
      mutateSurfaceCache<AssistantDetailSnapshot>(detailKey, (prev) => ({
        ...prev,
        assistant: { ...prev.assistant, ...patch },
      }));
    },
    [detailKey, directoryKey, id],
  );
  // The Settings tab renames the workspace badge (`onTeamChanged`) ahead of
  // the roster read catching up.
  const [localWorkspaceName, setTeamName] = useState<string | null>(null);
  // Fall back to the workspace list the shell already holds so the badge is
  // there on the first frame rather than popping in and shoving the row.
  const workspaceName =
    localWorkspaceName ??
    detail.data?.workspaceName ??
    workspaces.find((w) => w.id === assistant?.workspaceId)?.name ??
    null;
  // Caller's role on the assistant's workspace. Mirrors the API auth
  // model: a workspace admin/owner may edit clearance even when they
  // don't own the assistant. See packages/api/src/routes/assistants.ts
  // PATCH handler and docs/architecture/platform/sensitivity.md.
  const workspaceRole = detail.data?.workspaceRole ?? null;
  const [clearanceFeedback, setClearanceFeedback] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [savingClearance, setSavingClearance] = useState(false);
  const clearanceChange=useDepartmentChange(assistant?.workspaceId??workspaceId??"",async()=>{await detail.refresh();},id);

  async function handleSetClearance(next: Sensitivity) {
    if (!assistant) return;
    const prev = assistant.clearance;
    if (prev === next) return;
    if(assistant.workspaceId){
      setSavingClearance(true);setClearanceFeedback(null);
      try{
        const applied=await clearanceChange.save({type:'assistant.clearance.set',assistantId:id,clearance:next},`${assistant.name}: ${t.workspaceAccess.clearance}. ${prev?t.manage.sensitivity[prev]:''} → ${t.manage.sensitivity[next]}`);
        if(applied)setClearanceFeedback({type:'success',message:format(t.assistant.clearanceSelector.saved,{tier:t.manage.sensitivity[next]})});
      }finally{setSavingClearance(false)}
      return;
    }
    setSavingClearance(true);
    patchAssistant({ clearance: next });
    try {
      const res = await authFetch(`${API_URL}/api/assistants/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearance: next }),
      });
      if (!res.ok) {
        patchAssistant({ clearance: prev });

        const err = await res.json().catch(() => ({ error: "" }));
        setClearanceFeedback({
          type: "error",
          message: (err as { error?: string }).error || t.assistant.clearanceSelector.failed,
        });
      } else {
        setClearanceFeedback({
          type: "success",
          message: format(t.assistant.clearanceSelector.saved, { tier: t.manage.sensitivity[next] }),
        });
      }
    } catch {
      patchAssistant({ clearance: prev });

      setClearanceFeedback({ type: "error", message: t.assistant.clearanceSelector.networkError });
    } finally {
      setSavingClearance(false);
      setTimeout(() => setClearanceFeedback(null), 2500);
    }
  }

  if (!assistant) {
    // Nothing known about this row yet (no seed, no cache): a header-shaped
    // skeleton holds the geometry (N4), never a "Loading..." sentence.
    return (
      <div className="space-y-6 md:space-y-8 w-full" data-testid="assistant-detail-skeleton">
        <div className="flex items-start gap-4">
          <Skeleton className="size-14 shrink-0 rounded-[10px]" />
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-7 w-48" />
            <Skeleton className="h-3.5 w-32" />
          </div>
        </div>
        <Skeleton className="h-9 w-full max-w-md" />
      </div>
    );
  }

  return (
    <div className="space-y-6 md:space-y-8 w-full">
        {/* Header */}
        <div className="flex items-start gap-4">
          <button
            type="button"
            title={t.assistant.detailWrapper.randomizeIconTitle}
            className="relative group cursor-pointer"
            onClick={async () => {
              try {
                const res = await authFetch(`${API_URL}/api/assistants/${id}/regenerate-icon`, { method: "POST" });
                if (res.ok) {
                  const data = await res.json();
                  patchAssistant({ iconSeed: data.iconSeed });
                }
              } catch {}
            }}
          >
            <AssistantAvatar id={assistant.id} name={assistant.name} iconSeed={assistant.iconSeed} size="lg" />
            {/* Hover scrim on `md+`; below `md` a phone cannot hover, so a
                visible corner badge says the avatar is tappable (M2). */}
            <div className="absolute inset-0 hidden bg-black/40 rounded-[10px] md:flex md:opacity-0 md:group-hover:opacity-100 transition-opacity items-center justify-center">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.2" />
              </svg>
            </div>
            <span
              aria-hidden
              className="absolute -bottom-1 -right-1 flex size-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm md:hidden"
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.2" />
              </svg>
            </span>
          </button>
          <div className="min-w-0 flex-1">
            <h1 className="text-2xl font-semibold tracking-tight">{assistant.name}</h1>
            <div className="text-[13px] text-muted-foreground mt-1 flex items-center gap-2 flex-wrap">
              {workspaceName && assistant.workspaceId && (
                <span className="inline-flex items-center gap-1 text-[11px] bg-primary/10 text-primary px-2 py-0.5 rounded-full">
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="6" cy="6" r="3" />
                    <circle cx="12" cy="8" r="2.5" />
                    <path d="M1 14c0-2.5 2-4 5-4s5 1.5 5 4" />
                  </svg>
                  {workspaceName}
                </span>
              )}
              {/* Sensitivity is a cross-assistant isolation tool — only meaningful
                  for team-scoped assistants, so we group it with the team badge.
                  Editable inline for assistant owners + workspace admins/owners;
                  everyone else sees the read-only badge. Mirrors the API auth
                  model in packages/api/src/routes/assistants.ts. */}
              {assistant.clearance && assistant.workspaceId && (
                assistant.role === "owner" || workspaceRole === "owner" || workspaceRole === "admin" ? (
                  <Select
                    value={assistant.clearance}
                    onValueChange={(v) => handleSetClearance(v as Sensitivity)}
                    disabled={savingClearance||clearanceChange.busy}
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label={t.assistant.clearanceSelector.ariaLabel}
                      className="max-sm:min-h-11 w-auto gap-1 border-transparent bg-transparent px-2 py-0 text-[16px] hover:bg-muted/50 md:text-sm"
                    >
                      <SelectValue>
                        <SensitivityBadge tier={assistant.clearance} size="xs" />
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent align="start">
                      <SelectItem value="public"><SensitivityBadge tier="public" size="xs" /></SelectItem>
                      <SelectItem value="internal"><SensitivityBadge tier="internal" size="xs" /></SelectItem>
                      <SelectItem value="confidential"><SensitivityBadge tier="confidential" size="xs" /></SelectItem>
                    </SelectContent>
                  </Select>
                ) : (
                  <SensitivityBadge tier={assistant.clearance} size="xs" />
                )
              )}
              {clearanceFeedback && (
                <span
                  className={`text-[11px] ${
                    clearanceFeedback.type === "success" ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"
                  }`}
                >
                  {clearanceFeedback.message}
                </span>
              )}
            </div>
          </div>
        </div>

        <DepartmentChangeFeedback change={clearanceChange}/>

        {/* Tab nav — scrollable on mobile with arrow indicators */}
        <div className="border-b border-border">
          <ScrollableNav>
            <div className="flex gap-1">
              {TABS.map((t) => (
                <button
                  key={t.id}
                onClick={() => setTab(t.id)}
                className={`px-4 py-2.5 text-[13px] font-medium border-b-2 -mb-px transition-colors duration-150 whitespace-nowrap ${
                  tab === t.id
                    ? "border-primary text-primary"
                    : "border-transparent text-muted-foreground hover:text-foreground"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </ScrollableNav>
      </div>

      {/* Tab content */}
      <div>
        {!roleKnown && <TabBodySkeleton />}
        {roleKnown && tab === "brain" && (
          <BrainTab assistantId={id} workspaceId={assistant.workspaceId ?? null} />
        )}
        {roleKnown && tab === "tools" && (
          <ConnectorsTab key={`${workspaceId}:${id}:${viewer?.me.id}:${viewer?.role}`}
            assistantId={id}
            assistantClearance={assistant.clearance}
            workspaceId={assistant.workspaceId ?? null}
          />
        )}
        {roleKnown && tab === "api" && (
          <ApiKeysTab
            assistantId={id}
            workspaceId={assistant.workspaceId ?? null}
            role={assistant.role}
          />
        )}
        {roleKnown && tab === "settings" && (
          <SettingsTab
            assistantId={id}
            role={assistant.role}
            kind={assistant.kind}
            assistantName={assistant.name}
            workspaceId={assistant.workspaceId ?? null}
            onRenamed={(name) => patchAssistant({ name })}
            onTeamChanged={(newTeamId, newTeamName) => {
              patchAssistant({ workspaceId: newTeamId });
              setTeamName(newTeamName);
              onWorkspaceChanged?.(id, newTeamId);
            }}
          />
        )}
      </div>
    </div>
  );
}

const API_URL = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";

/**
 * Placeholder rows for a tab body whose first read has not landed. Holds the
 * geometry the real list will take (N4) so the swap-in does not shove the
 * page, where the old "Loading..." sentence collapsed it to one line.
 */
function ListSkeleton({ rows = 3, rowClassName = "h-16" }: { rows?: number; rowClassName?: string }) {
  return (
    <div className="space-y-3" aria-busy="true" data-testid="assistant-detail-list-skeleton">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className={cn("w-full rounded-xl", rowClassName)} />
      ))}
    </div>
  );
}

function TabBodySkeleton() {
  return (
    <div className="space-y-6" aria-busy="true" data-testid="assistant-detail-tab-skeleton">
      <Skeleton className="h-8 w-56 rounded-lg" />
      <ListSkeleton />
    </div>
  );
}

// ─── Channels tab — removed ────────────────────────────────────
//
// Channels are workspace-owned and managed entirely on Studio →
// Channels (apps/web/src/app/(app)/studio/channels/page.tsx).
// Previously this file rendered a per-assistant channels surface
// (connect / disconnect / model alias / setup wizards); that
// duplicated the workspace surface and is gone. Deep links into the
// old `?tab=channels` URL fall through to the new default ("brain").


// ─── Memory tab ─────────────────────────────────────────────────

type MemoryType = "identity" | "preference" | "context" | "connection";
type MemoryItem = {
  id: string;
  type: MemoryType;
  scope: string;
  summary: string;
  detail: string | null;
  tags: string[];
  confidence: number;
  recallCount: number;
  usefulRecallCount: number;
  lastRecalledAt: string | null;
  createdAt: string;
  updatedAt: string;
};
type MemoryStats = {
  total: number;
  totalRecalls: number;
};

const TYPE_COLORS: Record<MemoryType, string> = {
  identity: "bg-blue-500/15 text-blue-600 dark:text-blue-400",
  preference: "bg-purple-500/15 text-purple-400",
  context: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  connection: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
};

// ─── Brain tab (Memory + Knowledge sub-tabs) ─────────────────────

function BrainTab({ assistantId, workspaceId }: { assistantId: string; workspaceId: string | null }) {
  const t = useT();
  const [subTab, setSubTab] = useState<"memory" | "knowledge">("memory");

  return (
    <div className="space-y-6">
      <div className="flex gap-1 border-b border-border pb-2">
        {(["memory", "knowledge"] as const).map((sub) => (
          <button
            key={sub}
            onClick={() => setSubTab(sub)}
            className={`text-sm px-3 py-1.5 rounded-lg transition-colors ${
              subTab === sub ? "bg-muted text-foreground font-medium" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {sub === "memory" ? t.assistant.brainTab.subTabMemory : t.assistant.brainTab.subTabKnowledge}
          </button>
        ))}
      </div>

      {subTab === "memory" ? (
        <MemoryTab assistantId={assistantId} workspaceId={workspaceId} />
      ) : (
        <KnowledgeTab assistantId={assistantId} workspaceId={workspaceId} />
      )}
    </div>
  );
}

// ─── Memory tab ───────────────────────────────────────────────────

function MemoryTab({ assistantId, workspaceId }: { assistantId: string; workspaceId: string | null }) {
  const t = useT();
  const typeLabel = (type: MemoryType): string => {
    switch (type) {
      case "identity": return t.assistant.brainTab.typeIdentity;
      case "preference": return t.assistant.brainTab.typePreference;
      case "context": return t.assistant.brainTab.typeContext;
      case "connection": return t.assistant.brainTab.typeConnection;
      default: return type;
    }
  };
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [soul, setSoul] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  // Team memories
  const [teamMemories, setTeamMemories] = useState<MemoryItem[]>([]);
  const [teamTotal, setTeamTotal] = useState(0);
  const [teamOffset, setTeamOffset] = useState(0);
  const [teamLoading, setTeamLoading] = useState(false);
  const [showTeam, setShowTeam] = useState(true);
  const [offset, setOffset] = useState(0);
  const [typeFilter, setTypeFilter] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState("");
  const [isSearching, setIsSearching] = useState(false);
  const [selected, setSelected] = useState<MemoryItem | null>(null);
  const [editing, setEditing] = useState(false);
  const [editSummary, setEditSummary] = useState("");
  const [editDetail, setEditDetail] = useState("");
  const [editTags, setEditTags] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const filterRef = useRef<HTMLDivElement>(null);
  const LIMIT = 20;

  // Close dropdown on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (filterRef.current && !filterRef.current.contains(e.target as Node)) {
        setFilterOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  // Fetch memories list
  const fetchMemories = async (newOffset = 0, type = typeFilter) => {
    setLoading(true);
    const params = new URLSearchParams({
      limit: String(LIMIT),
      offset: String(newOffset),
    });
    if (type) params.set("type", type);

    try {
      const res = await authFetch(
        `${API_URL}/api/assistants/${assistantId}/memories?${params}`
      );
      if (res.ok) {
        const data = await res.json();
        setMemories(data.memories);
        setTotal(data.total);
        setOffset(newOffset);
      }
    } catch {
      // silently fail
    } finally {
      setLoading(false);
    }
  };

  // Debounced search on typing
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const debouncedSearch = useCallback(
    (q: string) => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(async () => {
        if (!q.trim()) {
          setIsSearching(false);
          fetchMemories(0);
          return;
        }
        setLoading(true);
        setIsSearching(true);
        try {
          const res = await authFetch(
            `${API_URL}/api/assistants/${assistantId}/memories/search?q=${encodeURIComponent(q.trim())}`
          );
          if (res.ok) {
            const data = await res.json();
            setMemories(data.memories);
            setTotal(data.memories.length);
            setOffset(0);
          }
        } catch {
          // silently fail
        } finally {
          setLoading(false);
        }
      }, 300);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [assistantId],
  );

  // Fetch stats + soul + initial list
  useEffect(() => {
    fetchMemories(0);
    authFetch(`${API_URL}/api/assistants/${assistantId}/memories/stats`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => { if (data) setStats(data); })
      .catch(() => {});
    authFetch(`${API_URL}/api/assistants/${assistantId}/memories/soul`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => { if (data) setSoul(data.soul); })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assistantId]);

  // Fetch team memories
  const fetchTeamMemories = useCallback((newOffset = 0) => {
    if (!workspaceId) return;
    setTeamLoading(true);
    authFetch(
      `${API_URL}/api/assistants/${assistantId}/memories/team?limit=20&offset=${newOffset}`
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { memories?: MemoryItem[]; total?: number } | null) => {
        if (data?.memories) setTeamMemories(data.memories);
        if (data?.total !== undefined) setTeamTotal(data.total);
        setTeamOffset(newOffset);
      })
      .catch(() => {})
      .finally(() => setTeamLoading(false));
  }, [assistantId, workspaceId]);

  useEffect(() => {
    if (workspaceId) fetchTeamMemories(0);
  }, [workspaceId, fetchTeamMemories]);

  // Save edits
  const handleSave = async () => {
    if (!selected) return;
    setSaving(true);
    try {
      const res = await authFetch(
        `${API_URL}/api/assistants/${assistantId}/memories/${selected.id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            summary: editSummary,
            detail: editDetail || null,
            tags: editTags
              .split(",")
              .map((t) => t.trim())
              .filter(Boolean),
          }),
        }
      );
      if (res.ok) {
        const data = await res.json();
        setSelected(data.memory);
        setEditing(false);
        fetchMemories(offset);
      }
    } catch {
      // silently fail
    } finally {
      setSaving(false);
    }
  };

  // Promote personal memory to team / demote team memory back to personal.
  // Assumes the caller already checked the right button is shown; the API
  // enforces the real rules (writer-only, team-member, team assistant).
  const [scopeChanging, setScopeChanging] = useState(false);
  const handleScopeChange = async (target: "team" | "user") => {
    if (!selected) return;
    setScopeChanging(true);
    try {
      const res = await authFetch(
        `${API_URL}/api/assistants/${assistantId}/memories/${selected.id}/scope`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope: target === "team" ? "workspace" : target }),
        }
      );
      if (res.ok) {
        const data = await res.json();
        setSelected(data.memory);
        fetchMemories(offset);
        if (workspaceId) fetchTeamMemories(teamOffset);
      }
    } catch {
      // silently fail
    } finally {
      setScopeChanging(false);
    }
  };

  // Delete
  const handleDelete = async (memoryId: string) => {
    try {
      const res = await authFetch(
        `${API_URL}/api/assistants/${assistantId}/memories/${memoryId}`,
        { method: "DELETE" }
      );
      if (res.ok || res.status === 204) {
        setSelected(null);
        fetchMemories(offset);
        // Refresh stats
        authFetch(`${API_URL}/api/assistants/${assistantId}/memories/stats`)
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => { if (data) setStats(data); })
          .catch(() => {});
      }
    } catch {
      // silently fail
    }
  };

  const openDetail = (m: MemoryItem) => {
    if (selected?.id === m.id) {
      setSelected(null);
      setEditing(false);
      return;
    }
    setSelected(m);
    setEditing(false);
    setEditSummary(m.summary);
    setEditDetail(m.detail ?? "");
    setEditTags(m.tags.join(", "));
  };

  const startEdit = () => {
    if (!selected) return;
    setEditSummary(selected.summary);
    setEditDetail(selected.detail ?? "");
    setEditTags(selected.tags.join(", "));
    setEditing(true);
  };

  const totalPages = Math.ceil(total / LIMIT);
  const currentPage = Math.floor(offset / LIMIT) + 1;

  return (
    <div className="space-y-6">
      {/* Stats bar */}
      {stats && stats.total > 0 && (
        <div className="flex items-center gap-6 text-[13px]">
          <div className="text-muted-foreground">
            <span className="text-foreground font-semibold">{stats.total}</span> {t.assistant.brainTab.statsMemories}
          </div>
          <div className="text-muted-foreground">
            <span className="text-foreground font-semibold">{stats.totalRecalls}</span> {t.assistant.brainTab.statsTotalRecalls}
          </div>
        </div>
      )}

      {/* SOUL display */}
      {soul && (
        <Section
          title={t.assistant.brainTab.soulTitle}
          description={t.assistant.brainTab.soulDesc}
        >
          <div className="px-5 py-4 text-[13px] text-foreground/80 whitespace-pre-wrap leading-relaxed">
            {soul}
          </div>
        </Section>
      )}

      {/* Search + filters */}
      <div className="flex items-center gap-3">
        <div className="flex-1 relative">
          <input
            type="text"
            placeholder={t.assistant.brainTab.searchPlaceholder}
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              debouncedSearch(e.target.value);
            }}
            className="w-full h-9 px-3 text-[16px] md:text-[13px] bg-secondary/50 border border-border rounded-lg text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
          />
          {isSearching && (
            <button
              onClick={() => {
                if (debounceRef.current) clearTimeout(debounceRef.current);
                setSearchQuery("");
                setIsSearching(false);
                fetchMemories(0);
              }}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[11px] text-muted-foreground hover:text-foreground"
            >
              {t.assistant.brainTab.clear}
            </button>
          )}
        </div>
        <div className="relative" ref={filterRef}>
          <button
            type="button"
            onClick={() => setFilterOpen(!filterOpen)}
            className="h-9 px-3 text-[13px] bg-secondary/50 border border-border rounded-lg text-foreground hover:bg-muted/40 transition-colors flex items-center gap-2"
          >
            {typeFilter ? typeLabel(typeFilter as MemoryType) : t.assistant.brainTab.allTypes}
            <svg
              width="12"
              height="12"
              viewBox="0 0 14 14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={`transition-transform duration-150 ${filterOpen ? "rotate-180" : ""}`}
            >
              <path d="M3.5 5.5L7 9l3.5-3.5" />
            </svg>
          </button>
          <div
            className={`absolute right-0 top-full mt-1 z-10 min-w-[140px] rounded-lg border border-border bg-background shadow-lg transition-[opacity,transform] duration-150 origin-top ${
              filterOpen
                ? "opacity-100 scale-100"
                : "opacity-0 scale-95 pointer-events-none"
            }`}
          >
            {[
              { value: "", label: t.assistant.brainTab.allTypes },
              { value: "identity", label: t.assistant.brainTab.typeIdentity },
              { value: "preference", label: t.assistant.brainTab.typePreference },
              { value: "context", label: t.assistant.brainTab.typeContext },
              { value: "connection", label: t.assistant.brainTab.typeConnection },
            ].map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => {
                  setTypeFilter(opt.value);
                  setFilterOpen(false);
                  setIsSearching(false);
                  setSearchQuery("");
                  if (debounceRef.current) clearTimeout(debounceRef.current);
                  fetchMemories(0, opt.value);
                }}
                className={`w-full text-left px-3 py-2 text-[13px] transition-colors first:rounded-t-lg last:rounded-b-lg ${
                  typeFilter === opt.value
                    ? "text-primary bg-primary/10"
                    : "text-foreground hover:bg-muted/40"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Memory list */}
      {loading && memories.length === 0 ? (
        <ListSkeleton rows={4} rowClassName="h-14" />
      ) : memories.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border p-10 text-center">
          <div className="text-sm text-foreground font-medium">
            {isSearching ? t.assistant.brainTab.noResults : t.assistant.brainTab.noMemoriesYet}
          </div>
          <div className="text-[13px] text-muted-foreground mt-1.5 max-w-md mx-auto">
            {isSearching
              ? t.assistant.brainTab.noResultsDesc
              : t.assistant.brainTab.noMemoriesDesc}
          </div>
        </div>
      ) : (
        <>
          <div className="rounded-xl border border-border overflow-hidden">
            {memories.map((m, i) => {
              const isSelected = selected?.id === m.id;
              return (
                <div key={m.id} className="min-w-0">
                  <button
                    type="button"
                    onClick={() => openDetail(m)}
                    className={`w-full text-left flex items-start gap-3 px-5 py-3.5 transition-colors hover:bg-muted/40 ${
                      i < memories.length - 1 && !isSelected ? "border-b border-border" : ""
                    } ${isSelected ? "bg-muted/30" : ""}`}
                  >
                    <span
                      className={`mt-0.5 px-1.5 py-0.5 rounded text-[11px] font-medium shrink-0 ${
                        TYPE_COLORS[m.type as MemoryType] ?? "bg-muted text-muted-foreground"
                      }`}
                    >
                      {typeLabel(m.type as MemoryType)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] text-foreground truncate">
                        {m.summary}
                      </div>
                      {m.tags.length > 0 && (
                        <div className="text-[11px] text-muted-foreground mt-0.5 truncate">
                          {m.tags.join(", ")}
                        </div>
                      )}
                    </div>
                    <div className="text-[11px] text-muted-foreground shrink-0 mt-0.5 flex items-center gap-2">
                      {m.recallCount > 0 && (() => {
                        const rate = (m.usefulRecallCount ?? 0) / m.recallCount;
                        const color = rate >= 0.5 ? "bg-emerald-500" : rate > 0 ? "bg-amber-500" : "bg-muted-foreground/30";
                        return (
                          <span
                            title={format(t.assistant.brainTab.recallTooltip, { count: m.recallCount, rate: Math.round(rate * 100) })}
                            className={`inline-block w-2 h-2 rounded-full shrink-0 ${color}`}
                          />
                        );
                      })()}
                      <span>{new Date(m.updatedAt).toLocaleDateString()}</span>
                    </div>
                  </button>
                  {/* Inline detail expand */}
                  <div
                    className={`grid transition-[grid-template-rows,opacity] duration-200 ease-in-out ${
                      isSelected
                        ? "grid-rows-[1fr] opacity-100"
                        : "grid-rows-[0fr] opacity-0"
                    }`}
                  >
                    <div className="overflow-hidden">
                      {isSelected && selected && (
                        <div className={`bg-muted/20 ${i < memories.length - 1 ? "border-b border-border" : ""}`}>
                          {/* Both rows wrap: the container is overflow-hidden,
                              so an unwrapped action row clips Delete / Close off
                              the right edge at 360px (M8). */}
                          <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5">
                            <span className="text-[11px] text-muted-foreground">
                              {format(t.assistant.brainTab.scopeAndConfidence, { scope: selected.scope, percent: Math.round(selected.confidence * 100) })}
                            </span>
                            <div className="flex flex-wrap items-center gap-2">
                              {!editing && (
                                <>
                                  <button
                                    onClick={(e) => { e.stopPropagation(); startEdit(); }}
                                    className="inline-flex h-9 items-center text-[12px] font-medium px-3 rounded-lg sm:h-6 border border-border text-foreground hover:bg-muted/40 transition-colors"
                                  >
                                    {t.assistant.brainTab.edit}
                                  </button>
                                  {workspaceId && selected.scope !== "workspace" && (
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        if (await confirmDialog({
                                          title: t.assistant.brainTab.promoteTitle,
                                          description: t.assistant.brainTab.promoteDesc,
                                          confirmLabel: t.assistant.brainTab.promoteConfirm,
                                        })) {
                                          handleScopeChange("team");
                                        }
                                      }}
                                      disabled={scopeChanging}
                                      className="inline-flex h-9 items-center text-[12px] font-medium px-3 rounded-lg sm:h-6 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/10 transition-colors disabled:opacity-50"
                                    >
                                      {scopeChanging ? t.assistant.brainTab.promoting : t.assistant.brainTab.promoteToTeam}
                                    </button>
                                  )}
                                  {workspaceId && selected.scope === "workspace" && (
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        if (await confirmDialog({
                                          title: t.assistant.brainTab.makePersonalTitle,
                                          description: t.assistant.brainTab.makePersonalDesc,
                                          confirmLabel: t.assistant.brainTab.makePersonalConfirm,
                                        })) {
                                          handleScopeChange("user");
                                        }
                                      }}
                                      disabled={scopeChanging}
                                      className="inline-flex h-9 items-center text-[12px] font-medium px-3 rounded-lg sm:h-6 border border-border text-foreground hover:bg-muted/40 transition-colors disabled:opacity-50"
                                    >
                                      {scopeChanging ? t.assistant.brainTab.updating : t.assistant.brainTab.makePersonal}
                                    </button>
                                  )}
                                  <button
                                    onClick={async (e) => {
                                      e.stopPropagation();
                                      if (await confirmDialog({
                                        title: t.assistant.brainTab.deleteTitle,
                                        description: t.assistant.brainTab.deleteDesc,
                                        confirmLabel: t.assistant.brainTab.deleteConfirm,
                                        variant: "destructive",
                                      })) {
                                        handleDelete(selected.id);
                                      }
                                    }}
                                    className="inline-flex h-9 items-center text-[12px] font-medium px-3 rounded-lg sm:h-6 border border-destructive/30 text-destructive hover:bg-destructive/10 transition-colors"
                                  >
                                    {t.assistant.brainTab.delete}
                                  </button>
                                </>
                              )}
                              <button
                                onClick={(e) => { e.stopPropagation(); setSelected(null); }}
                                className="text-[12px] text-muted-foreground hover:text-foreground ml-1"
                              >
                                {t.assistant.brainTab.close}
                              </button>
                            </div>
                          </div>

                          {/* View mode */}
                          {!editing && (
                            <div className="px-5 pb-4 space-y-3">
                              <div>
                                <div className="text-[11px] text-muted-foreground uppercase tracking-wider font-medium mb-1">
                                  {t.assistant.brainTab.summary}
                                </div>
                                <div className="text-[13px] text-foreground">
                                  {selected.summary}
                                </div>
                              </div>
                              {selected.detail && (
                                <div>
                                  <div className="text-[11px] text-muted-foreground uppercase tracking-wider font-medium mb-1">
                                    {t.assistant.brainTab.detail}
                                  </div>
                                  <div className="text-[13px] text-foreground/80 whitespace-pre-wrap leading-relaxed">
                                    {selected.detail}
                                  </div>
                                </div>
                              )}
                              {selected.tags.length > 0 && (
                                <div>
                                  <div className="text-[11px] text-muted-foreground uppercase tracking-wider font-medium mb-1">
                                    {t.assistant.brainTab.tags}
                                  </div>
                                  <div className="flex flex-wrap gap-1.5">
                                    {selected.tags.map((tag) => (
                                      <span
                                        key={tag}
                                        className="px-2 py-0.5 rounded-md bg-muted text-[11px] text-muted-foreground"
                                      >
                                        {tag}
                                      </span>
                                    ))}
                                  </div>
                                </div>
                              )}
                              <div className="flex items-center gap-4 text-[11px] text-muted-foreground pt-1">
                                <span>{format(t.assistant.brainTab.created, { date: new Date(selected.createdAt).toLocaleDateString() })}</span>
                                <span>{format(t.assistant.brainTab.updated, { date: new Date(selected.updatedAt).toLocaleDateString() })}</span>
                                {selected.recallCount > 0 && (
                                  <>
                                    <span>{format(t.assistant.brainTab.recalledTimes, { count: selected.recallCount })}</span>
                                    <span>{format(t.assistant.brainTab.usefulPercent, { percent: Math.round(((selected.usefulRecallCount ?? 0) / selected.recallCount) * 100) })}</span>
                                  </>
                                )}
                              </div>
                            </div>
                          )}

                          {/* Edit mode */}
                          {editing && (
                            <div className="px-5 pb-4 space-y-4">
                              <div>
                                <label className="text-[11px] text-muted-foreground uppercase tracking-wider font-medium">
                                  {t.assistant.brainTab.summary}
                                </label>
                                <input
                                  type="text"
                                  value={editSummary}
                                  onChange={(e) => setEditSummary(e.target.value)}
                                  onClick={(e) => e.stopPropagation()}
                                  className="mt-1 w-full h-9 px-3 text-[16px] md:text-[13px] bg-secondary/50 border border-border rounded-lg text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                                />
                              </div>
                              <div>
                                <label className="text-[11px] text-muted-foreground uppercase tracking-wider font-medium">
                                  {t.assistant.brainTab.detail}
                                </label>
                                <textarea
                                  value={editDetail}
                                  onChange={(e) => setEditDetail(e.target.value)}
                                  onClick={(e) => e.stopPropagation()}
                                  rows={4}
                                  className="mt-1 w-full px-3 py-2 text-[16px] md:text-[13px] bg-secondary/50 border border-border rounded-lg text-foreground focus:outline-none focus:ring-1 focus:ring-primary resize-none"
                                />
                              </div>
                              <div>
                                <label className="text-[11px] text-muted-foreground uppercase tracking-wider font-medium">
                                  {t.assistant.brainTab.tagsCommaSeparated}
                                </label>
                                <input
                                  type="text"
                                  value={editTags}
                                  onChange={(e) => setEditTags(e.target.value)}
                                  onClick={(e) => e.stopPropagation()}
                                  className="mt-1 w-full h-9 px-3 text-[16px] md:text-[13px] bg-secondary/50 border border-border rounded-lg text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                                />
                              </div>
                              <div className="flex items-center gap-2 pt-1">
                                <button
                                  onClick={(e) => { e.stopPropagation(); handleSave(); }}
                                  disabled={saving}
                                  className="text-[12px] font-medium px-4 py-1.5 rounded-lg bg-action text-action-foreground hover:bg-action/90 transition-colors disabled:opacity-50"
                                >
                                  {saving ? t.assistant.brainTab.saving : t.assistant.brainTab.save}
                                </button>
                                <button
                                  onClick={(e) => { e.stopPropagation(); setEditing(false); }}
                                  className="text-[12px] font-medium px-3 py-1.5 rounded-lg border border-border text-foreground hover:bg-muted/40 transition-colors"
                                >
                                  {t.assistant.brainTab.cancel}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Pagination */}
          {!isSearching && totalPages > 1 && (
            <div className="flex items-center justify-between text-[13px]">
              <button
                onClick={() => fetchMemories(offset - LIMIT)}
                disabled={offset === 0}
                className="px-3 py-1.5 rounded-lg border border-border text-foreground disabled:opacity-40 disabled:cursor-not-allowed hover:bg-muted/40 transition-colors"
              >
                {t.assistant.brainTab.previous}
              </button>
              <span className="text-muted-foreground">
                {format(t.assistant.brainTab.pageOf, { current: currentPage, total: totalPages })}
              </span>
              <button
                onClick={() => fetchMemories(offset + LIMIT)}
                disabled={offset + LIMIT >= total}
                className="px-3 py-1.5 rounded-lg border border-border text-foreground disabled:opacity-40 disabled:cursor-not-allowed hover:bg-muted/40 transition-colors"
              >
                {t.assistant.brainTab.next}
              </button>
            </div>
          )}
        </>
      )}

      {/* Team memories section */}
      {workspaceId && (
        <div className="mt-8 border-t border-border pt-6">
          <button
            onClick={() => setShowTeam(!showTeam)}
            className="flex items-center gap-2 text-sm font-medium mb-4"
          >
            <svg
              className={`w-4 h-4 text-muted-foreground transition-transform ${showTeam ? "rotate-180" : ""}`}
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            >
              <path d="M4 6l4 4 4-4" />
            </svg>
            {t.assistant.brainTab.teamMemoriesTitle}
            <span className="text-[11px] text-muted-foreground font-normal">
              ({teamTotal})
            </span>
          </button>

          {showTeam && (
            <>
              {teamLoading && teamMemories.length === 0 ? (
                <ListSkeleton rows={2} rowClassName="h-12" />
              ) :teamMemories.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border p-6 text-center">
                  <div className="text-sm text-foreground font-medium">{t.assistant.brainTab.noTeamMemoriesTitle}</div>
                  <div className="text-[13px] text-muted-foreground mt-1">
                    {t.assistant.brainTab.noTeamMemoriesDesc}
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-border overflow-hidden">
                  {teamMemories.map((m, i) => (
                    <div
                      key={m.id}
                      className={`flex items-start gap-3 px-5 py-3.5 ${
                        i < teamMemories.length - 1 ? "border-b border-border" : ""
                      }`}
                    >
                      <span
                        className={`mt-0.5 px-1.5 py-0.5 rounded text-[11px] font-medium shrink-0 ${
                          TYPE_COLORS[m.type as MemoryType] ?? "bg-muted text-muted-foreground"
                        }`}
                      >
                        {typeLabel(m.type as MemoryType)}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] text-foreground truncate">
                          {m.summary}
                        </div>
                        {m.tags.length > 0 && (
                          <div className="text-[11px] text-muted-foreground mt-0.5 truncate">
                            {m.tags.join(", ")}
                          </div>
                        )}
                      </div>
                      <span className="text-[11px] text-muted-foreground shrink-0 mt-0.5">
                        {new Date(m.updatedAt).toLocaleDateString()}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {/* Team pagination */}
              {teamTotal > 20 && (
                <div className="flex items-center justify-center gap-3 mt-4 text-[13px]">
                  <button
                    onClick={() => fetchTeamMemories(Math.max(0, teamOffset - 20))}
                    disabled={teamOffset === 0}
                    className="px-3 py-1.5 rounded-lg border border-border text-foreground disabled:opacity-40 disabled:cursor-not-allowed hover:bg-muted/40 transition-colors"
                  >
                    {t.assistant.brainTab.previous}
                  </button>
                  <span className="text-muted-foreground">
                    {format(t.assistant.brainTab.pageOf, { current: Math.floor(teamOffset / 20) + 1, total: Math.ceil(teamTotal / 20) })}
                  </span>
                  <button
                    onClick={() => fetchTeamMemories(teamOffset + 20)}
                    disabled={teamOffset + 20 >= teamTotal}
                    className="px-3 py-1.5 rounded-lg border border-border text-foreground disabled:opacity-40 disabled:cursor-not-allowed hover:bg-muted/40 transition-colors"
                  >
                    {t.assistant.brainTab.next}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

    </div>
  );
}

// ─── Shared layout components ───────────────────────────────────

function Section({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section>
      <div className="mb-3">
        <h2 className="text-[13px] font-semibold text-foreground tracking-tight uppercase">
          {title}
        </h2>
        <p className="text-[12px] text-muted-foreground mt-0.5">{description}</p>
      </div>
      <div className="rounded-xl border border-border overflow-hidden">
        {children}
      </div>
    </section>
  );
}

// ─── Cost tab ───────────────────────────────────────────────────

type CostResponse = {
  plan: string;
  share: {
    percent: number;        // share of the monthly credit allowance
    rawPercent: number;
    costUsd: number;
    creditsUsed: number;
    creditCap: number;
    userSharePercent: number;
  };
  modelMix: Array<{ model: string; percent: number }>;
  dailyTrend: Array<{ date: string; relative: number }>;
};

const MODEL_COLORS: Record<string, string> = {
  Flash: "bg-blue-400",
  Pro: "bg-purple-400",
  "Flash 2.5": "bg-cyan-400",
  Opus: "bg-amber-400",
  Sonnet: "bg-rose-400",
  Haiku: "bg-emerald-400",
};

// ─── Connectors tab ────────────────────────────────────────────

type UserConnector = {
  id: string;
  /** Canonical registry id when `id` is an instance governance key. */
  providerId?: string;
  name: string;
  /** Non-secret identity for the connected account, when known. */
  connectedEmail?: string;
  connected: boolean;  // Layer 1: user has authenticated/connected
  enabled: boolean;    // Layer 2: enabled for this assistant
  custom?: boolean;
  url?: string;
  icon_url?: string;
  category?: "official" | "community";
  // Source of the connector: a personal one the team-owner has connected,
  // a team-native one (the team owns the credential), a grant from a
  // team member who exposed their personal connector to the team, or a
  // built-in workspace primitive (Workspace Files) — always-on, no
  // credential, synthesized by the route so its per-assistant tool
  // policy is governable here.
  scope?: "personal" | "team-native" | "team-grant" | "builtin";
  // Backing connector_instance id. Multi-account providers use it for one
  // independently governed top-level card per connection; team-native rows
  // also use it for workspace policy routes.
  instanceId?: string;
};

type ToolPerm = {
  name: string;
  description: string;
  classification: "read" | "write" | "destructive" | "unknown";
  appPolicy: "allow" | "ask" | "block";
  assistantPolicy: "allow" | "ask" | "block";
  defaultPolicy?: ToolPolicy;
  effectivePolicy: "allow" | "ask" | "block";
};

type SkillItem = {
  id: string;
  name: string;
  description: string;
  whenToUse?: string;
  category: string;
  requiresConnectors: string[];
  source: string;
  enabled: boolean;
  starred?: boolean;
};

/**
 * A `workspace_skills` row. Carries BOTH keys: `rowId` addresses the
 * `workspace_skill_enablement` allowlist that the toggle writes, `id` is the
 * slug that stars and the legacy override are keyed by. Kept as a separate
 * type from `SkillItem` because the two groups are toggled through different
 * routes and must never be mixed into one list - a shared shape is exactly how
 * a toggle ends up writing the wrong table.
 * Spec: docs/architecture/engine/skill-system.md -> "Per-assistant enablement".
 */
type WorkspaceSkillItem = SkillItem & { rowId: string };

const SOURCE_ORDER: Record<string, number> = { builtin: 0, community: 1, user: 2 };

// Generic so a WorkspaceSkillItem[] keeps its `rowId` through the sort - the
// key the toggle routes on. Narrowing to SkillItem[] here would force a cast
// back at the call site, which is how a workspace toggle ends up on the
// built-in route.
function sortSkillsForDisplay<T extends SkillItem>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const aStar = a.starred ? 0 : 1;
    const bStar = b.starred ? 0 : 1;
    if (aStar !== bStar) return aStar - bStar;
    const aSrc = SOURCE_ORDER[a.source] ?? 99;
    const bSrc = SOURCE_ORDER[b.source] ?? 99;
    if (aSrc !== bSrc) return aSrc - bSrc;
    return a.name.localeCompare(b.name);
  });
}

function ConnectorsTab({
  assistantId,
  assistantClearance,
  workspaceId,
}: {
  assistantId: string;
  /** Threaded to the browser-identities panel: enablement alone is not a grant. */
  assistantClearance?: Sensitivity;
  workspaceId: string | null;
}) {
  const t = useT();
  const params = useParams<{ workspaceId: string }>();
  const routeWs = params?.workspaceId ?? "";
  const studioHref = (segment: string) => `/w/${routeWs}/studio/${segment}`;
  const query = useSearchParams();
  const openConnectors = query.get("tab") === "connectors" ||
    (query.get("tab") === "tools" && query.get("subTab") === "connectors");
  const requestedInstance = openConnectors && query.get("assistant") === assistantId && routeWs === workspaceId
    ? query.get("connectorInstanceId") : null;
  const [subTab, setSubTab] = useState<"home-apps" | "connectors" | "browser-identities" | "skills">(openConnectors ? "connectors" : "home-apps");
  const openedInstance = useRef<string | null>(null);
  const linkedRow = useRef<HTMLButtonElement>(null);
  const [listError, setListError] = useState(false);
  const [userConnectors, setUserConnectors] = useState<UserConnector[]>([]);
  const [loading, setLoading] = useState(true);
  const [toggling, setToggling] = useState<string | null>(null);
  const [expandedTools, setExpandedTools] = useState<string | null>(null);
  const [toolsMap, setToolsMap] = useState<Record<string, { tools: ToolPerm[]; serverName: string; loading: boolean; readOnly?: boolean; failure?: "signed" | "denied" | "load" }>>({});

  // Skills state. Two groups, two tables, two routes - see WorkspaceSkillItem.
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [workspaceSkills, setWorkspaceSkills] = useState<WorkspaceSkillItem[]>([]);
  const [skillScope, setSkillScope] = useState<"builtin" | "workspace">("builtin");
  const [skillsLoading, setSkillsLoading] = useState(true);
  const [skillsError, setSkillsError] = useState(false);

  const fetchSkills = useCallback(() => {
    authFetch(`${API_URL}/api/assistants/${assistantId}/skills`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { skills?: SkillItem[]; workspaceSkills?: WorkspaceSkillItem[] } | null) => {
        if (data?.skills) setSkills(data.skills);
        // Always assign - an empty array is a real answer ("this workspace has
        // no skills"), and skipping it would leave a stale list on screen.
        if (data) setWorkspaceSkills(data.workspaceSkills ?? []);
        // `null` means the response was not ok. The route 500s rather than
        // returning a half list, so failing quietly here would put an empty
        // Workspace tab on screen that reads as "no skills" - the same
        // degrade-hides-a-failure shape the route was just fixed to avoid.
        setSkillsError(!data);
      })
      .catch(() => setSkillsError(true))
      .finally(() => setSkillsLoading(false));
  }, [assistantId]);

  async function toggleSkill(skillId: string, enabled: boolean) {
    setSkills((prev) => prev.map((s) => (s.id === skillId ? { ...s, enabled } : s)));
    const action = enabled ? "enable" : "disable";
    const res = await authFetch(`${API_URL}/api/assistants/${assistantId}/skills/${skillId}/${action}`, { method: "POST" });
    if (!res.ok) {
      setSkills((prev) => prev.map((s) => (s.id === skillId ? { ...s, enabled: !enabled } : s)));
    }
  }

  // Workspace skills go to the allowlist route, keyed by ROW UUID - not the
  // slug the legacy route above takes. Mixing the two silently writes the
  // wrong table, which is the bug this whole surface exists to fix.
  async function toggleWorkspaceSkill(rowId: string, enabled: boolean) {
    setWorkspaceSkills((prev) => prev.map((s) => (s.rowId === rowId ? { ...s, enabled } : s)));
    const action = enabled ? "enable" : "disable";
    const res = await authFetch(
      `${API_URL}/api/assistants/${assistantId}/workspace-skills/${encodeURIComponent(rowId)}/${action}`,
      { method: "POST" },
    );
    if (!res.ok) {
      setWorkspaceSkills((prev) => prev.map((s) => (s.rowId === rowId ? { ...s, enabled: !enabled } : s)));
    }
  }

  // Stars are keyed by slug and carry no table or workspace scope, so one
  // handler serves both groups.
  async function toggleStar(skillId: string, starred: boolean) {
    setSkills((prev) => prev.map((s) => (s.id === skillId ? { ...s, starred } : s)));
    setWorkspaceSkills((prev) => prev.map((s) => (s.id === skillId ? { ...s, starred } : s)));
    const action = starred ? "star" : "unstar";
    const res = await authFetch(`${API_URL}/api/skills/${encodeURIComponent(skillId)}/${action}`, { method: "POST" });
    if (!res.ok) {
      setSkills((prev) => prev.map((s) => (s.id === skillId ? { ...s, starred: !starred } : s)));
      setWorkspaceSkills((prev) => prev.map((s) => (s.id === skillId ? { ...s, starred: !starred } : s)));
    }
  }

  const rosterRequest = useRef(0);
  const fetchConnectors = useCallback(() => {
    const request = ++rosterRequest.current;
    authFetch(`${API_URL}/api/assistants/${assistantId}/connectors`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { connectors?: UserConnector[] } | null) => {
        if (request !== rosterRequest.current) return;
        if (!Array.isArray(data?.connectors)) throw new Error("Connector list unavailable");
        setUserConnectors(data.connectors);
        setListError(false);
      })
      .catch(() => {
        if (request !== rosterRequest.current) return;
        setListError(true);
        setUserConnectors([]);
      })
      .finally(() => { if (request === rosterRequest.current) setLoading(false); });
  }, [assistantId]);

  useEffect(() => {
    fetchConnectors();
    fetchSkills();
    const onFocus = () => { if (document.visibilityState === "visible") { fetchConnectors(); fetchSkills(); } };
    document.addEventListener("visibilitychange", onFocus);
    return () => document.removeEventListener("visibilitychange", onFocus);
  }, [fetchConnectors, fetchSkills]);

  const allConnectors = userConnectors;

  async function toggleAssistantEnabled(id: string, enable: boolean) {
    setToggling(id);
    // Optimistic update
    setUserConnectors((prev) =>
      prev.map((c) => (c.id === id ? { ...c, enabled: enable } : c))
    );
    try {
      await authFetch(
        `${API_URL}/api/assistants/${assistantId}/connectors/${encodeURIComponent(id)}/${enable ? "enable" : "disable"}`,
        { method: "POST" }
      );
    } catch {
      // Revert on failure
      setUserConnectors((prev) =>
        prev.map((c) => (c.id === id ? { ...c, enabled: !enable } : c))
      );
    } finally {
      setToggling(null);
    }
  }

  // Built-in primitives (Workspace Files / Office / Computer Use) have no
  // connector instance, so the enable/disable route above has nothing to write
  // that the runtime reads. Their on/off IS the capability grant — the same
  // `assistant_capabilities` row `filterToolsByCapabilities` checks on every
  // execution path. Different route, identical row semantics.
  // See docs/architecture/features/builtin-primitives.md.
  async function toggleBuiltinCapability(capability: string, enable: boolean) {
    setToggling(capability);
    setUserConnectors((prev) =>
      prev.map((c) => (c.id === capability ? { ...c, enabled: enable } : c))
    );
    try {
      const res = await authFetch(
        `${API_URL}/api/assistants/${assistantId}/primitive-grants/${encodeURIComponent(capability)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: enable }),
        }
      );
      if (!res.ok) throw new Error("toggle failed");
      // Trust the server's post-write read rather than the optimistic guess —
      // the grant is idempotent and a concurrent edit from another surface
      // would otherwise leave this tab showing a state the DB disagrees with.
      const data = (await res.json()) as { capability: string; enabled: boolean };
      setUserConnectors((prev) =>
        prev.map((c) => (c.id === data.capability ? { ...c, enabled: data.enabled } : c))
      );
    } catch {
      setUserConnectors((prev) =>
        prev.map((c) => (c.id === capability ? { ...c, enabled: !enable } : c))
      );
    } finally {
      setToggling(null);
    }
  }

  const authorityVersion = useRef(0);
  useEffect(() => {
    function invalidate(event: Event) {
      const target = (event as CustomEvent<{workspaceId?: string}>).detail?.workspaceId;
      if (target && target !== workspaceId) return;
      authorityVersion.current++;
      setToolsMap({});
      setExpandedTools(null);
      fetchConnectors();
    }
    window.addEventListener(WORKSPACE_IDENTITY_REFRESH_EVENT, invalidate);
    window.addEventListener(ORGANIZATION_CHANGED_EVENT, invalidate);
    return () => {
      window.removeEventListener(WORKSPACE_IDENTITY_REFRESH_EVENT, invalidate);
      window.removeEventListener(ORGANIZATION_CHANGED_EVENT, invalidate);
    };
  }, [workspaceId, fetchConnectors]);

  const loadTools = useCallback(async (connectorId: string) => {
    const version = authorityVersion.current;
    setToolsMap((prev) => ({ ...prev, [connectorId]: { tools: [], serverName: "", loading: true } }));
    try {
      // Use assistant-scoped endpoint — returns L1 + L2 + effective policy
      const res = await authFetch(`${API_URL}/api/assistants/${assistantId}/connectors/${encodeURIComponent(connectorId)}/tools`);
      if (res.ok) {
        const data = await res.json();
        if (version !== authorityVersion.current) return;
        if (!Array.isArray(data.tools)) throw new Error("Tool list unavailable");
        setToolsMap((prev) => ({ ...prev, [connectorId]: { tools: data.tools, serverName: data.serverName ?? "", loading: false, readOnly: data.readOnly === true } }));
      } else {
        const signedUnavailable = res.status === 403 && (await res.json().catch(() => null))?.signedDiscovery === true;
        if (version !== authorityVersion.current) return;
        setToolsMap((prev) => ({ ...prev, [connectorId]: { serverName: "", loading: false, failure: signedUnavailable ? "signed" : res.status === 403 ? "denied" : "load", tools: [] } }));
      }
    } catch {
      if (version !== authorityVersion.current) return;
      setToolsMap((prev) => ({ ...prev, [connectorId]: { ...prev[connectorId], loading: false, failure: "load", tools: [] } }));
    }
  }, [assistantId]);

  // The URL identifies a row, never a credential or a tool endpoint. Only the
  // selected assistant's current roster supplies the exact governance key.
  const target = requestedInstance ? userConnectors.find(c =>
    c.scope === "team-native" && c.custom && c.instanceId === requestedInstance
  ) : undefined;
  useEffect(() => {
    if (subTab !== "connectors" || loading || !requestedInstance || !target ||
        openedInstance.current === requestedInstance) return;
    openedInstance.current = requestedInstance;
    linkedRow.current?.focus({ preventScroll: true });
    linkedRow.current?.scrollIntoView?.({ block: "nearest" });
    if (target.connected && target.enabled) {
      setExpandedTools(target.id);
      void loadTools(target.id);
    }
  }, [subTab, loading, requestedInstance, target, loadTools]);

  // At the end of a long list the browser cannot scroll past the collapsed
  // row. Reveal the first tools after layout, unless the user moved focus.
  const linkedTools = target && expandedTools === target.id ? toolsMap[target.id] : undefined;
  useEffect(() => {
    if (linkedTools && !linkedTools.loading && linkedRow.current === document.activeElement) {
      linkedRow.current?.scrollIntoView?.({ block: "center" });
    }
  }, [linkedTools]);

  const STRICTNESS: Record<string, number> = { allow: 0, ask: 1, block: 2 };
  function strictest(a: string, b: string): "allow" | "ask" | "block" {
    return (STRICTNESS[a] ?? 0) >= (STRICTNESS[b] ?? 0) ? a as "allow" | "ask" | "block" : b as "allow" | "ask" | "block";
  }

  async function handlePolicyChange(connectorId: string, serverName: string, toolName: string, policy: "allow" | "ask" | "block") {
    if (toolsMap[connectorId]?.readOnly) return;
    // Optimistic update — recompute effective policy
    setToolsMap((prev) => {
      const entry = prev[connectorId];
      if (!entry || entry.readOnly) return prev;
      return {
        ...prev,
        [connectorId]: {
          ...entry,
          tools: entry.tools.map((t) =>
            t.name === toolName
              ? { ...t, assistantPolicy: policy, effectivePolicy: strictest(t.appPolicy, policy) }
              : t
          ),
        },
      };
    });
    try {
      // Save to assistant-scoped endpoint (L2)
      const response = await authFetch(`${API_URL}/api/assistants/${assistantId}/connectors/${encodeURIComponent(connectorId)}/tools/policy`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serverName, toolName, policy }),
      });
      if (!response.ok) await loadTools(connectorId);
    } catch {
      loadTools(connectorId);
    }
  }

  function toggleExpand(c: UserConnector) {
    if (expandedTools === c.id) {
      setExpandedTools(null);
    } else {
      setExpandedTools(c.id);
      if (c.connected && c.enabled && !toolsMap[c.id]?.loading) loadTools(c.id);
    }
  }

  const SKILL_CATEGORY_COLORS: Record<string, string> = {
    productivity: "bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/20",
    communication: "bg-green-500/10 text-green-600 dark:text-green-400 border-green-500/20",
    research: "bg-purple-500/10 text-purple-400 border-purple-500/20",
    custom: "bg-orange-500/10 text-orange-400 border-orange-500/20",
  };

  return (
    <div className="space-y-6">
      {/* Sub-tab toggle: Mini apps / Connectors / Browser identities / Skills */}
      <ScrollableNav className="flex gap-1 border-b border-border pb-2">
        {(["home-apps", "connectors", "browser-identities", "skills"] as const).map((sub) => (
          <button
            key={sub}
            type="button"
            aria-pressed={subTab === sub}
            onClick={() => { setSubTab(sub); if (sub === "connectors") fetchConnectors(); }}
            className={`shrink-0 rounded-lg px-3 py-1.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-md:min-h-11 [@media(pointer:coarse)]:min-h-11 ${
              subTab === sub ? "bg-muted text-foreground font-medium" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {sub === "home-apps"
              ? t.assistant.toolsTab.homeApps.title
              : sub === "skills"
              ? t.assistant.toolsTab.subTabSkills
              : sub === "browser-identities"
                ? t.assistant.toolsTab.subTabBrowserIdentities
                : t.assistant.toolsTab.subTabConnectors}
          </button>
        ))}
      </ScrollableNav>

      {subTab === "home-apps" ? (
        <HomeAppToolSettings key={assistantId} assistantId={assistantId} />
      ) : subTab === "browser-identities" ? (
        <BrowserIdentitiesPanel
          assistantId={assistantId}
          assistantClearance={assistantClearance}
          workspaceId={workspaceId}
        />
      ) : subTab === "skills" ? (
        <div className="space-y-3">
          <div className="flex items-start justify-between gap-4">
            <p className="text-xs text-muted-foreground">
              {t.assistant.toolsTab.skillsDescPrefix}{" "}
              <Link href={studioHref("skills")} className="text-primary hover:underline font-medium">{t.assistant.toolsTab.skillsSettingsLink}</Link>.
            </p>
          </div>
          {/*
            One tab per enablement table. The two behave oppositely (built-ins
            are on until turned off; workspace skills are off until added), so
            each tab states its own default - a bare toggle grid cannot express
            that, and guessing wrong is how a user concludes the switch is
            broken.
          */}
          <div className="flex gap-1">
            {(["builtin", "workspace"] as const).map((scope) => (
              <button
                key={scope}
                onClick={() => setSkillScope(scope)}
                className={`text-xs px-2.5 py-1 rounded-md transition-colors ${
                  skillScope === scope ? "bg-muted text-foreground font-medium" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {scope === "builtin"
                  ? format(t.assistant.toolsTab.skillScopeBuiltin, { count: String(skills.length) })
                  : format(t.assistant.toolsTab.skillScopeWorkspace, { count: String(workspaceSkills.length) })}
              </button>
            ))}
          </div>
          <p className="text-[11px] text-muted-foreground/80">
            {skillScope === "builtin"
              ? t.assistant.toolsTab.skillScopeBuiltinHint
              : t.assistant.toolsTab.skillScopeWorkspaceHint}
          </p>
          {skillsError && (
            <p className="text-xs text-destructive">{t.assistant.toolsTab.skillsLoadFailed}</p>
          )}
          {(() => {
            const visible: Array<SkillItem & { rowId?: string }> =
              skillScope === "builtin" ? skills : workspaceSkills;
            if (skillsLoading) {
              return (
                <div className="space-y-3">
                  {[1, 2, 3].map((i) => <div key={i} className="h-20 rounded-xl bg-muted/30 animate-pulse" />)}
                </div>
              );
            }
            // Do not render "no skills yet" over a failed load - the user
            // cannot tell an empty workspace from a broken request.
            if (skillsError && visible.length === 0) return null;
            if (visible.length === 0) {
              return (
                <div className="py-10 text-center space-y-2">
                  <p className="text-sm text-muted-foreground">
                    {skillScope === "workspace"
                      ? t.assistant.toolsTab.noWorkspaceSkillsYet
                      : t.assistant.toolsTab.noSkillsYet}
                  </p>
                  <Link
                    href={studioHref("skills")}
                    className="text-xs font-medium text-primary hover:underline"
                  >
                    {t.assistant.toolsTab.createCustomSkill}
                  </Link>
                </div>
              );
            }
            return sortSkillsForDisplay(visible).map((item) => {
              return (
              <div key={item.rowId ?? item.id} className="flex items-start gap-3 rounded-xl border border-border bg-card p-4 transition-colors">
                <button
                  type="button"
                  onClick={() => toggleStar(item.id, !item.starred)}
                  aria-pressed={!!item.starred}
                  title={item.starred ? t.assistant.toolsTab.skillUnstar : t.assistant.toolsTab.skillStar}
                  className={`shrink-0 -m-2 p-2.5 rounded transition-colors sm:m-0 sm:mt-0.5 sm:p-1 ${
                    item.starred
                      ? "text-amber-600 hover:text-amber-500 dark:text-amber-400 dark:hover:text-amber-300"
                      : "text-muted-foreground/60 hover:text-amber-600 dark:hover:text-amber-400"
                  }`}
                >
                  <svg
                    width="16" height="16" viewBox="0 0 20 20"
                    fill={item.starred ? "currentColor" : "none"}
                    stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"
                  >
                    <path d="M10 2l2.09 6.26H18l-4.77 3.48L15.18 18 10 14.27 4.82 18l1.95-6.26L2 8.26h5.91z" />
                  </svg>
                </button>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap mb-1">
                    <span className="text-sm font-medium text-foreground">{item.name}</span>
                    <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full border ${SKILL_CATEGORY_COLORS[item.category] ?? SKILL_CATEGORY_COLORS.custom}`}>
                      {item.category}
                    </span>
                    {item.source !== "builtin" && (
                      <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full border border-border text-muted-foreground">
                        {item.source === "community" ? t.assistant.toolsTab.skillCommunity : t.assistant.toolsTab.skillCustom}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed">{item.description}</p>
                  {item.requiresConnectors.length > 0 && (
                    <p className="text-[11px] text-muted-foreground/70 mt-1">{format(t.assistant.toolsTab.skillRequires, { connectors: item.requiresConnectors.join(", ") })}</p>
                  )}
                </div>
                <button
                  type="button" role="switch" aria-checked={item.enabled}
                  onClick={() => item.rowId
                    ? toggleWorkspaceSkill(item.rowId, !item.enabled)
                    : toggleSkill(item.id, !item.enabled)}
                  className={`shrink-0 relative inline-flex h-7 w-12 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 sm:h-5 sm:w-9 ${item.enabled ? "bg-primary" : "bg-muted"}`}
                >
                  <span className={`pointer-events-none inline-block size-6 rounded-full bg-background shadow-sm transition-transform duration-200 sm:size-4 ${item.enabled ? "translate-x-5 sm:translate-x-4" : "translate-x-0"}`} />
                </button>
              </div>
              );
            });
          })()}
        </div>
      ) : (
      <div className="space-y-4">
      <p className="text-xs text-muted-foreground">
        {t.assistant.toolsTab.connectorsDesc}
      </p>

      <div className="space-y-2">
        {loading && <ListSkeleton rows={4} />}
        {!loading && (listError || (requestedInstance && (!target?.connected || !target.enabled))) && (
          <div role="status" className="text-sm text-muted-foreground">
            {listError ? t.settings.connectors.wsToolLoadError : t.attendedSourceSetup.connectionUnavailable}
            <Button variant="outline" className="ml-2 max-sm:min-h-11" onClick={fetchConnectors}>{t.settings.connectors.wsToolRetry}</Button>
          </div>
        )}
        {!loading && allConnectors.map((c) => {
          const isExpanded = expandedTools === c.id;
          const providerId = c.providerId ?? c.id;

          return (
            <div key={c.id} className={`border rounded-xl overflow-hidden transition-colors duration-150 ${isExpanded ? "border-primary/30 bg-muted/20" : "border-border"}`}>
              {/* Row */}
              <div className="flex items-center justify-between gap-4 px-5 py-3">
                <button ref={target === c ? linkedRow : undefined} aria-expanded={isExpanded && c.connected && c.enabled}
                  onClick={() => c.connected && c.enabled && toggleExpand(c)}
                  className="flex items-center gap-3 min-w-0 flex-1 text-left max-sm:min-h-11">
                  <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
                    <ConnectorIcon connectorId={providerId} iconUrl={c.icon_url} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-medium truncate">{c.name}</span>
                      {c.custom && (
                        <span className="text-[10px] uppercase tracking-wider font-medium bg-muted text-muted-foreground px-1.5 py-0.5 rounded">Custom</span>
                      )}
                      {c.scope === "team-native" && (
                        <span className="text-[10px] uppercase tracking-wider font-medium bg-primary/15 text-primary px-1.5 py-0.5 rounded">{t.assistant.toolsTab.scopeTeamNative}</span>
                      )}
                      {c.scope === "team-grant" && (
                        <span className="text-[10px] uppercase tracking-wider font-medium bg-amber-500/15 text-amber-600 dark:text-amber-400 px-1.5 py-0.5 rounded">{t.assistant.toolsTab.scopeTeamGrant}</span>
                      )}
                      {c.scope === "builtin" && (
                        <span className="text-[10px] uppercase tracking-wider font-medium bg-muted text-muted-foreground px-1.5 py-0.5 rounded">{t.assistant.toolsTab.scopeBuiltin}</span>
                      )}
                    </div>
                    {c.custom && c.url && (
                      <div className="text-[11px] text-muted-foreground truncate">{c.url}</div>
                    )}
                    {c.connectedEmail && c.connectedEmail !== c.name && (
                      <div className="text-[11px] text-muted-foreground truncate">
                        {c.connectedEmail}
                      </div>
                    )}
                  </div>
                </button>

                <div className="flex items-center gap-3 shrink-0">
                  {!c.connected ? (
                    c.scope === "team-native" && workspaceId ? (
                      <Link href={studioHref("connectors")} className="text-[11px] text-primary hover:underline font-medium">
                        {t.assistant.toolsTab.setUpInWorkspace}
                      </Link>
                    ) : c.scope === "team-grant" ? (
                      <span className="text-[11px] text-muted-foreground">
                        {t.assistant.toolsTab.disconnectedByMember}
                      </span>
                    ) : (
                      <Link href={studioHref("connectors")} className="text-[11px] text-primary hover:underline font-medium">
                        {t.assistant.toolsTab.setUpInSettings}
                      </Link>
                    )
                  ) : (
                    <>
                      {c.connected && isExpanded && (
                        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-muted-foreground transition-transform duration-200 rotate-180">
                          <path d="M3 5l4 4 4-4" />
                        </svg>
                      )}
                      {/* Built-in primitives switch through the capability
                          route (no connector instance to enable/disable), every
                          other row through the connector route. Same control,
                          because to the user it is the same question. */}
                      {c.scope === "builtin" && HOME_APP_TOOL_CONFIG.some((app) => app.capability === c.id) ? (
                        <button type="button" className="text-xs text-primary" onClick={(e) => { e.stopPropagation(); setSubTab("home-apps"); }}>
                          {t.assistant.toolsTab.homeApps.policies}
                        </button>
                      ) : <button
                        type="button" role="switch" aria-checked={c.enabled}
                        disabled={toggling === c.id}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (c.scope === "builtin") toggleBuiltinCapability(c.id, !c.enabled);
                          else toggleAssistantEnabled(c.id, !c.enabled);
                        }}
                        className={`relative inline-flex h-7 w-12 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:h-5 sm:w-9 ${c.enabled ? "bg-primary" : "bg-muted"}`}
                      >
                        <span className={`pointer-events-none inline-block size-6 rounded-full bg-background shadow-sm transition-transform duration-200 sm:size-4 ${c.enabled ? "translate-x-5 sm:translate-x-4" : "translate-x-0"}`} />
                      </button>}
                    </>
                  )}
                </div>
              </div>

              {/* Expanded: tool permissions */}
              <div className={`grid ${target === c ? "" : "transition-[grid-template-rows] duration-200 ease-out"} ${isExpanded && c.connected && c.enabled ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}>
                <div className="overflow-hidden">
                  <div className="px-5 pb-4 pt-1">
                    {isExpanded && c.connected && c.enabled && (toolsMap[c.id]?.failure
                      ? <div className="space-y-2 text-sm text-muted-foreground">
                          <p role="status">{toolsMap[c.id].failure === "signed" ? t.attendedSourceSetup.signedUnavailable
                            : toolsMap[c.id].failure === "denied" ? t.attendedSourceSetup.toolsDenied : t.settings.connectors.wsToolLoadError}</p>
                          <Button variant="outline" className="max-sm:min-h-11" onClick={() => void loadTools(c.id)}>{t.settings.connectors.wsToolRetry}</Button>
                        </div>
                      : <ConnectorToolGovernance
                      connectorId={providerId}
                      scope={c.scope}
                      loading={toolsMap[c.id]?.loading}
                      readOnly={toolsMap[c.id]?.readOnly}
                      tools={(toolsMap[c.id]?.tools ?? []).map((tool) => ({
                        name: tool.name,
                        description: tool.description,
                        classification: tool.classification,
                        currentPolicy: tool.effectivePolicy as ToolPolicy,
                        defaultPolicy: tool.defaultPolicy,
                        minStrictness: tool.appPolicy as ToolPolicy,
                      }))}
                      onPolicyChange={(toolName, policy) =>
                        handlePolicyChange(c.id, toolsMap[c.id]?.serverName ?? c.id, toolName, policy)
                      }
                      workspaceId={workspaceId}
                      instanceId={c.instanceId}
                    />)}
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <div className="text-[13px] text-muted-foreground">
        {t.assistant.toolsTab.connectMorePrefix}{" "}
        <Link href={studioHref("connectors")} className="text-primary hover:underline font-medium">{t.assistant.toolsTab.settingsLink}</Link>.
      </div>
      </div>
      )}
    </div>
  );
}

// ─── Cost tab ──────────────────────────────────────────────────

function CostTab({ assistantId }: { assistantId: string }) {
  const t = useT();
  const [data, setData] = useState<CostResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    authFetch(`${API_URL}/api/assistants/${assistantId}/usage`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: CostResponse | null) => {
        if (d) setData(d);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, [assistantId]);

  if (loading) {
    return (
      <div className="text-[13px] text-muted-foreground py-10 text-center">
        {t.assistant.settingsTab.costLoading}
      </div>
    );
  }

  if (!data || (data.share.percent === 0 && data.dailyTrend.length === 0)) {
    return (
      <div className="rounded-xl border border-dashed border-border p-10 text-center">
        <div className="text-sm text-foreground font-medium">{t.assistant.settingsTab.noUsageTitle}</div>
        <div className="text-[13px] text-muted-foreground mt-1.5 max-w-md mx-auto">
          {t.assistant.settingsTab.noUsageDesc}
        </div>
      </div>
    );
  }

  const plan = data.plan.charAt(0).toUpperCase() + data.plan.slice(1);

  return (
    <div className="space-y-8">
      {/* Monthly credit share */}
      <Section
        title={t.assistant.settingsTab.creditShareTitle}
        description={t.assistant.settingsTab.creditShareDesc}
      >
        <div className="px-5 py-4">
          <div className="flex items-center gap-6">
            <div className="w-44 shrink-0">
              <div className="text-sm font-semibold">{format(t.assistant.settingsTab.planLabel, { plan })}</div>
              <div className="text-xs text-muted-foreground mt-0.5">
                {data.share.userSharePercent > 0
                  ? format(t.assistant.settingsTab.percentOfTotal, { percent: data.share.userSharePercent })
                  : t.assistant.settingsTab.noUsageInWindow}
              </div>
            </div>
            <div className="flex-1 min-w-0">
              <div className="h-1.5 bg-muted rounded-full overflow-hidden">
                <div
                  className="h-full bg-primary rounded-full transition-all"
                  style={{ width: `${Math.min(data.share.percent, 100)}%` }}
                />
              </div>
            </div>
            <div className="w-16 shrink-0 text-right">
              <span className="text-sm text-muted-foreground tabular-nums">
                {format(t.assistant.settingsTab.percentUsed, { percent: data.share.percent })}
              </span>
            </div>
          </div>
        </div>
      </Section>

      {/* Model mix */}
      {data.modelMix.length > 0 && (
        <Section
          title={t.assistant.settingsTab.modelMixTitle}
          description={t.assistant.settingsTab.modelMixDesc}
        >
          <div className="px-5 py-4 space-y-3">
            {/* Stacked bar */}
            <div className="h-1.5 bg-muted rounded-full overflow-hidden flex">
              {data.modelMix.map((m) => (
                <div
                  key={m.model}
                  className={`h-full ${MODEL_COLORS[m.model] ?? "bg-muted-foreground"} first:rounded-l-full last:rounded-r-full`}
                  style={{ width: `${m.percent}%` }}
                />
              ))}
            </div>
            {/* Legend */}
            <div className="flex items-center gap-4">
              {data.modelMix.map((m) => (
                <div key={m.model} className="flex items-center gap-1.5 text-[13px]">
                  <span
                    className={`w-2 h-2 rounded-full ${MODEL_COLORS[m.model] ?? "bg-muted-foreground"}`}
                  />
                  <span className="text-muted-foreground">
                    {m.model} <span className="text-foreground font-medium">{m.percent}%</span>
                  </span>
                </div>
              ))}
            </div>
          </div>
        </Section>
      )}

      {/* Activity trend */}
      {data.dailyTrend.length > 0 && (
        <Section
          title={t.assistant.settingsTab.activityTitle}
          description={t.assistant.settingsTab.activityDesc}
        >
          <div className="px-5 py-4">
            <div className="flex items-end gap-[3px] h-16">
              {data.dailyTrend.map((d) => (
                <div
                  key={d.date}
                  className="flex-1 bg-primary/80 rounded-t min-h-[1px]"
                  style={{ height: `${Math.max(d.relative * 100, 1.5)}%` }}
                />
              ))}
            </div>
            <div className="flex justify-between mt-2 text-[11px] text-muted-foreground">
              <span>{t.assistant.settingsTab.fourWeeksAgo}</span>
              <span>{t.assistant.settingsTab.today}</span>
            </div>
          </div>
        </Section>
      )}

      {/* Low-usage footnote */}
      {data.share.rawPercent > 0 && data.share.rawPercent < 1 && (
        <p className="text-xs text-muted-foreground leading-relaxed">
          {format(t.assistant.settingsTab.lowUsageFootnote, {
            creditsUsed: data.share.creditsUsed.toLocaleString(),
            creditCap: data.share.creditCap.toLocaleString(),
          })}
        </p>
      )}
    </div>
  );
}

// ─── Settings tab ────────────────────────────────────────────────

export type DecisionPlaybookRuleView = {
  id: string;
  rule: string;
  rationale: string | null;
  provenance: unknown;
  status: "suggested" | "active" | "rejected" | "retired";
  createdBy: "reflection" | "owner" | "decision_reflection";
  appliesToUserId: string | null;
  applicabilityKind: "general" | "email" | "tool";
  applicabilityKey: string | null;
  evidenceCount: number;
  decidedByUserId: string | null;
};

function decisionRuleProvenance(provenance: unknown): {
  sourceKinds: string[];
  firstEvidenceAt: string | null;
  lastEvidenceAt: string | null;
} {
  if (!provenance || typeof provenance !== "object" || Array.isArray(provenance)) {
    return { sourceKinds: [], firstEvidenceAt: null, lastEvidenceAt: null };
  }
  const value = provenance as Record<string, unknown>;
  return {
    sourceKinds: Array.isArray(value.sourceKinds)
      ? value.sourceKinds.filter((item): item is string => typeof item === "string").slice(0, 8)
      : [],
    firstEvidenceAt: typeof value.firstEvidenceAt === "string" ? value.firstEvidenceAt : null,
    lastEvidenceAt: typeof value.lastEvidenceAt === "string" ? value.lastEvidenceAt : null,
  };
}

/** Content-minimized decision card shared by suggested/active/retired groups. */
export function DecisionPlaybookRuleCard({
  rule,
  canDecide,
  deciding,
  onDecision,
}: {
  rule: DecisionPlaybookRuleView;
  canDecide: boolean;
  deciding: boolean;
  onDecision: (decision: "approve" | "reject" | "retire") => void;
}) {
  const t = useT();
  const learned = rule.createdBy === "decision_reflection" && rule.appliesToUserId !== null;
  const provenance = decisionRuleProvenance(rule.provenance);
  const applicability = rule.applicabilityKind === "email"
    ? t.assistant.settings.playbookApplicabilityEmail
    : rule.applicabilityKind === "tool"
      ? t.assistant.settings.playbookApplicabilityTool
      : t.assistant.settings.playbookApplicabilityGeneral;
  const sourceLabels = provenance.sourceKinds.map((source) =>
    source === "reviewed_email"
      ? t.assistant.settings.playbookSourceReviewedEmail
      : source === "tool_denial"
        ? t.assistant.settings.playbookSourceToolDecision
        : t.assistant.settings.playbookSourceDecision,
  );
  const dateRange = provenance.firstEvidenceAt
    ? `${new Date(provenance.firstEvidenceAt).toLocaleDateString()}${
        provenance.lastEvidenceAt && provenance.lastEvidenceAt !== provenance.firstEvidenceAt
          ? ` - ${new Date(provenance.lastEvidenceAt).toLocaleDateString()}`
          : ""
      }`
    : null;

  return (
    <div className="py-2.5 space-y-1.5">
      <div className="flex items-start justify-between gap-3">
        <div className="text-[14px] text-foreground">
          {rule.rule}
          {rule.createdBy === "reflection" && rule.status === "active" && !rule.decidedByUserId && (
            <span className="ml-2 align-middle text-[10px] font-medium uppercase tracking-wide text-muted-foreground border border-border rounded px-1 py-0.5">
              {t.assistant.settings.playbookLegacyAutoBadge}
            </span>
          )}
        </div>
        {rule.status === "active" && canDecide && (
          <button
            onClick={() => onDecision("retire")}
            disabled={deciding}
            className="min-h-11 shrink-0 px-2.5 py-1.5 text-[12px] font-medium rounded-md border border-border text-muted-foreground hover:bg-muted disabled:opacity-50 transition-colors md:min-h-0"
          >
            {t.assistant.settings.playbookRetire}
          </button>
        )}
      </div>
      {learned ? (
        <div className="space-y-1 text-[11px] text-muted-foreground">
          <div className="font-medium text-foreground/75">
            {t.assistant.settings.playbookLearnedFromDecisions}
          </div>
          <div>
            {applicability}
            {rule.applicabilityKey ? `: ${rule.applicabilityKey}` : ""}
            {` · ${format(t.assistant.settings.playbookEvidenceCount, { count: rule.evidenceCount })}`}
          </div>
          {(provenance.sourceKinds.length > 0 || dateRange) && (
            <div>
              {sourceLabels.length > 0
                ? format(t.assistant.settings.playbookSourceKinds, {
                    sources: sourceLabels.join(", "),
                  })
                : ""}
              {sourceLabels.length > 0 && dateRange ? " · " : ""}
              {dateRange ?? ""}
            </div>
          )}
        </div>
      ) : rule.rationale ? (
        <div className="text-[12px] text-muted-foreground">{rule.rationale}</div>
      ) : null}
      {rule.status === "suggested" && (
        canDecide ? (
          <div className="flex gap-2 pt-1">
            <button
              onClick={() => onDecision("approve")}
              disabled={deciding}
              className="min-h-11 px-2.5 py-1.5 text-[12px] font-medium rounded-md bg-action text-action-foreground hover:bg-action/80 disabled:opacity-50 transition-colors md:min-h-0"
            >
              {t.assistant.settings.playbookApprove}
            </button>
            <button
              onClick={() => onDecision("reject")}
              disabled={deciding}
              className="min-h-11 px-2.5 py-1.5 text-[12px] font-medium rounded-md border border-border text-muted-foreground hover:bg-muted disabled:opacity-50 transition-colors md:min-h-0"
            >
              {t.assistant.settings.playbookReject}
            </button>
          </div>
        ) : (
          <div className="text-[11px] text-muted-foreground">
            {t.assistant.settings.playbookOwnerOnly}
          </div>
        )
      )}
    </div>
  );
}

type Charter = { mission: string; audience: string; success: string; instructions: string };
const EMPTY_CHARTER: Charter = { mission: "", audience: "", success: "", instructions: "" };

function charterEquals(a: Charter, b: Charter): boolean {
  return (Object.keys(a) as (keyof Charter)[]).every((f) => a[f].trim() === b[f].trim());
}

type AssistantSettingsSnapshot = {
  name: string | null;
  charter: Charter;
  workspaceId: string | null;
  workspaceName: string | null;
  defaultModelAlias: string | null;
  playbook: DecisionPlaybookRuleView[] | null;
};

/** The Settings tab's one read: the assistant row and its playbook in parallel. */
export async function fetchAssistantSettings(assistantId: string): Promise<AssistantSettingsSnapshot> {
  const [res, playbookRes] = await Promise.all([
    authFetch(`${API_URL}/api/assistants/${assistantId}`),
    authFetch(`${API_URL}/api/assistants/${assistantId}/playbook`).catch(() => null),
  ]);
  if (!res.ok) throw new Error(`assistant ${res.status}`);
  const data = (await res.json()) as {
    name?: string;
    charter?: { mission?: string; audience?: string; success?: string; instructions?: string } | null;
    workspaceId?: string | null;
    defaultModelAlias?: string;
  };
  let playbook: DecisionPlaybookRuleView[] | null = null;
  if (playbookRes?.ok) {
    const pb = (await playbookRes.json().catch(() => null)) as { rules?: DecisionPlaybookRuleView[] } | null;
    if (Array.isArray(pb?.rules)) playbook = pb.rules;
  }
  let workspaceName: string | null = null;
  if (data.workspaceId) {
    try {
      const w = await authFetch(`${API_URL}/api/workspaces/${data.workspaceId}`);
      if (w.ok) workspaceName = ((await w.json()) as { name?: string } | null)?.name ?? null;
    } catch {
      // The workspace row still shows its id-derived state; the name lands
      // on the next revalidation.
    }
  }
  return {
    name: data.name ?? null,
    charter: {
      mission: data.charter?.mission ?? "",
      audience: data.charter?.audience ?? "",
      success: data.charter?.success ?? "",
      instructions: data.charter?.instructions ?? "",
    },
    workspaceId: data.workspaceId ?? null,
    workspaceName,
    defaultModelAlias: data.defaultModelAlias ?? null,
    playbook,
  };
}

function SettingsTab({
  assistantId,
  role,
  kind,
  assistantName,
  workspaceId,
  onRenamed,
  onTeamChanged,
}: {
  assistantId: string;
  role: string;
  kind?: "standard" | "app" | "primary";
  assistantName: string;
  workspaceId: string | null;
  onRenamed: (name: string) => void;
  onTeamChanged: (workspaceId: string | null, workspaceName: string | null) => void;
}) {
  const t = useT();
  const router = useRouter();
  const params = useParams<{ workspaceId: string }>();
  const routeWs = params?.workspaceId ?? "";
  // The tab's read (charter, default tier, playbook, workspace name) rides a
  // cached key (instant-navigation N1): a revisit paints the filled form on
  // the first frame instead of collapsing the Charter card to a loading line
  // and re-expanding it, which shoved every section below it. Local state
  // stays the editable draft; a revalidated read is adopted only into clean
  // drafts (the editable-draft rule), and every save writes through the key.
  const settingsKey = routeWs ? assistantSettingsCacheKey(routeWs, assistantId) : null;
  const settings = useCachedResource<AssistantSettingsSnapshot>(settingsKey, () =>
    fetchAssistantSettings(assistantId),
  );
  const initial = settings.data;
  const patchSettings = useCallback(
    (patch: Partial<AssistantSettingsSnapshot>) => {
      mutateSurfaceCache<AssistantSettingsSnapshot>(settingsKey, (prev) => ({ ...prev, ...patch }));
    },
    [settingsKey],
  );
  const [name, setName] = useState(initial?.name ?? assistantName);
  // Charter: the one identity item (migration 418) that replaced bio +
  // custom instructions. `mission` is shown on the public chat page
  // (/c/<token>) and surfaced to sibling assistants as `purpose` in
  // listConnectedAssistants; `instructions` is the Layer 2 persona prose.
  // Mission / audience / success are owner-only; instructions is editable
  // by every member (mirrors the PATCH gate in
  // packages/api/src/routes/assistants.ts).
  const emptyCharter: Charter = EMPTY_CHARTER;
  const [charter, setCharter] = useState<Charter>(initial?.charter ?? emptyCharter);
  const [savedCharter, setSavedCharter] = useState<Charter>(initial?.charter ?? emptyCharter);
  const loaded = settings.data !== undefined;
  const [saving, setSaving] = useState<"name" | "charter" | null>(null);
  const playbook = settings.data?.playbook ?? null;
  const [decidingRule, setDecidingRule] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState("");
  const [deleting, setDeleting] = useState(false);

  // Default model tier (assistants.default_model_alias, migration 416). Read
  // by the surfaces that have no channel routing row to carry a tier - the
  // hosted official Telegram + WhatsApp bots - and used to seed a newly
  // attached channel. Connected channels are re-tiered in Studio > Channels;
  // the public API and chat link have their own tier on the API tab.
  const [defaultModel, setDefaultModel] = useState<ModelAlias>(
    isModelAlias(initial?.defaultModelAlias) ? initial.defaultModelAlias : "pro",
  );
  const [savingModel, setSavingModel] = useState(false);

  // Team state
  const [currentTeamId, setCurrentTeamId] = useState<string | null>(initial?.workspaceId ?? workspaceId);
  const [currentTeamName, setCurrentTeamName] = useState<string | null>(initial?.workspaceName ?? null);
  const [teams, setTeams] = useState<{ id: string; name: string }[]>([]);
  const [showTeamPicker, setShowTeamPicker] = useState(false);
  const [teamLoading, setTeamLoading] = useState(false);

  // Channel-model gating reads the *workspace* plan (billing is per-workspace,
  // migration 143). `currentTeamId` is the live id (updates if the assistant
  // is moved to a different workspace mid-session). Orphan assistants with
  // no workspace fall back to 'free' — the backend re-validates the plan
  // on PATCH, so this is purely a UX guard.
  const { workspaces } = useWorkspaces();
  const workspacePlan =
    workspaces.find((w) => w.id === currentTeamId)?.plan ?? "free";

  // Adopt a newly landed or revalidated read. Drafts the user is editing
  // keep their text; everything else follows the server.
  const adoptedRef = useRef<AssistantSettingsSnapshot | undefined>(initial);
  useEffect(() => {
    const next = settings.data;
    if (!next || next === adoptedRef.current) return;
    const prev = adoptedRef.current;
    adoptedRef.current = next;
    const draftClean = charterEquals(charter, savedCharter);
    setSavedCharter(next.charter);
    if (draftClean) setCharter(next.charter);
    if (name === (prev?.name ?? assistantName)) setName(next.name ?? assistantName);
    if (!savingModel && isModelAlias(next.defaultModelAlias)) setDefaultModel(next.defaultModelAlias);
    if (next.workspaceId) {
      setCurrentTeamId(next.workspaceId);
      if (next.workspaceName) setCurrentTeamName(next.workspaceName);
    }
    // Only a new read should trigger adoption; the draft values are read,
    // not tracked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.data]);

  function showFeedback(type: "success" | "error", message: string) {
    setFeedback({ type, message });
    setTimeout(() => setFeedback(null), 3000);
  }

  async function decideRule(ruleId: string, decision: "approve" | "reject" | "retire") {
    setDecidingRule(ruleId);
    try {
      const res = await authFetch(`${API_URL}/api/assistants/${assistantId}/playbook/${ruleId}/decision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision }),
      });
      if (res.ok) {
        const { rule } = (await res.json()) as { rule: DecisionPlaybookRuleView };
        mutateSurfaceCache<AssistantSettingsSnapshot>(settingsKey, (current) => ({
          ...current,
          playbook: current.playbook?.map((r) => (r.id === ruleId ? rule : r)) ?? null,
        }));
      } else {
        const err = await res.json().catch(() => ({}));
        showFeedback("error", err.message ?? err.error ?? t.assistant.settings.playbookDecisionFailed);
      }
    } catch {
      showFeedback("error", t.assistant.settingsTab.feedbackNetworkError);
    } finally {
      setDecidingRule(null);
    }
  }

  async function saveName() {
    if (!name.trim() || name.trim() === assistantName) return;
    setSaving("name");
    try {
      const res = await authFetch(`${API_URL}/api/assistants/${assistantId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim() }),
      });
      if (res.ok) {
        const data = await res.json();
        onRenamed(data.name);
        patchSettings({ name: data.name });
        showFeedback("success", t.assistant.settingsTab.feedbackNameUpdated);
      } else {
        const err = await res.json().catch(() => ({ error: t.assistant.settingsTab.feedbackFailedToUpdate }));
        showFeedback("error", err.error ?? t.assistant.settingsTab.feedbackFailedToUpdateName);
      }
    } catch {
      showFeedback("error", t.assistant.settingsTab.feedbackNetworkError);
    } finally {
      setSaving(null);
    }
  }

  const charterDirty = (Object.keys(charter) as (keyof typeof emptyCharter)[])
    .some((f) => charter[f].trim() !== savedCharter[f].trim());

  async function saveCharter() {
    // Send only the fields that changed: the API rejects a whole request if
    // it carries a field above the caller's rights (strictest-field rule),
    // so a member editing instructions must not accidentally bundle the
    // owner-only identity fields.
    const patch: Record<string, string | null> = {};
    for (const f of Object.keys(charter) as (keyof typeof emptyCharter)[]) {
      if (charter[f].trim() !== savedCharter[f].trim()) {
        patch[f] = charter[f].trim() || null;
      }
    }
    if (Object.keys(patch).length === 0) return;
    setSaving("charter");
    try {
      const res = await authFetch(`${API_URL}/api/assistants/${assistantId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ charter: patch }),
      });
      if (res.ok) {
        const data = await res.json();
        const updated = {
          mission: data.charter?.mission ?? "",
          audience: data.charter?.audience ?? "",
          success: data.charter?.success ?? "",
          instructions: data.charter?.instructions ?? "",
        };
        setCharter(updated);
        setSavedCharter(updated);
        patchSettings({ charter: updated });
        showFeedback("success", t.assistant.settingsTab.feedbackCharterUpdated);
      } else {
        const err = await res.json().catch(() => ({ error: t.assistant.settingsTab.feedbackFailedToUpdate }));
        showFeedback("error", err.error ?? t.assistant.settingsTab.feedbackFailedToUpdateCharter);
      }
    } catch {
      showFeedback("error", t.assistant.settingsTab.feedbackNetworkError);
    } finally {
      setSaving(null);
    }
  }

  async function saveDefaultModelAlias(value: ModelAlias) {
    const prev = defaultModel;
    setDefaultModel(value);
    setSavingModel(true);
    try {
      const res = await authFetch(`${API_URL}/api/assistants/${assistantId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ defaultModelAlias: value }),
      });
      if (res.ok) {
        patchSettings({ defaultModelAlias: value });
        showFeedback("success", t.assistant.settings.defaultModelSaved);
      } else {
        setDefaultModel(prev);
        showFeedback("error", t.assistant.settings.defaultModelFailed);
      }
    } catch {
      setDefaultModel(prev);
      showFeedback("error", t.assistant.settingsTab.feedbackNetworkError);
    } finally {
      setSavingModel(false);
    }
  }

  async function handleDelete() {
    if (deleteConfirm !== assistantName) return;
    setDeleting(true);
    try {
      const res = await authFetch(`${API_URL}/api/assistants/${assistantId}`, {
        method: "DELETE",
      });
      if (res.ok || res.status === 204) {
        mutateSurfaceCache<StudioAssistantSummary[]>(assistantsCacheKey(routeWs),
          rows => rows.filter(row => row.id !== assistantId));
        router.replace(`/w/${routeWs}/brain`);
      } else {
        const err = await res.json().catch(() => ({ error: t.assistant.settingsTab.feedbackFailedToDelete }));
        showFeedback("error", err.message ?? err.error ?? t.assistant.settingsTab.feedbackFailedToDelete);
        setDeleting(false);
      }
    } catch {
      showFeedback("error", t.assistant.settingsTab.feedbackNetworkError);
      setDeleting(false);
    }
  }

  async function handleShowTeamPicker() {
    setShowTeamPicker(true);
    setTeamLoading(true);
    try {
      const res = await authFetch(`${API_URL}/api/workspaces`);
      if (res.ok) {
        const data = await res.json();
        setTeams(data.teams ?? []);
      }
    } catch {
      // ignore
    } finally {
      setTeamLoading(false);
    }
  }

  async function handleAddToTeam(selectedTeamId: string) {
    try {
      const res = await authFetch(
        `${API_URL}/api/workspaces/${selectedTeamId}/assistants/${assistantId}/adopt`,
        { method: "POST" }
      );
      if (res.ok) {
        const team = teams.find((tm) => tm.id === selectedTeamId);
        setCurrentTeamId(selectedTeamId);
        setCurrentTeamName(team?.name ?? null);
        patchSettings({ workspaceId: selectedTeamId, workspaceName: team?.name ?? null });
        setShowTeamPicker(false);
        onTeamChanged(selectedTeamId, team?.name ?? null);
        showFeedback("success", t.assistant.settingsTab.feedbackAddedToWorkspace);
      } else {
        const err = await res.json().catch(() => ({}));
        showFeedback("error", (err as { error?: string }).error ?? t.assistant.settingsTab.feedbackFailedToAddToWorkspace);
      }
    } catch {
      showFeedback("error", t.assistant.settingsTab.feedbackNetworkError);
    }
  }

  async function handleRemoveFromTeam() {
    if (!currentTeamId) return;
    try {
      const res = await authFetch(
        `${API_URL}/api/workspaces/${currentTeamId}/assistants/${assistantId}/remove`,
        { method: "POST" }
      );
      if (res.ok) {
        setCurrentTeamId(null);
        setCurrentTeamName(null);
        patchSettings({ workspaceId: null, workspaceName: null });
        onTeamChanged(null, null);
        showFeedback("success", t.assistant.settingsTab.feedbackRemovedFromWorkspace);
      } else {
        const err = await res.json().catch(() => ({}));
        showFeedback("error", (err as { error?: string }).error ?? t.assistant.settingsTab.feedbackFailedToRemoveFromWorkspace);
      }
    } catch {
      showFeedback("error", t.assistant.settingsTab.feedbackNetworkError);
    }
  }

  const isOwner = role === "owner";
  // Rename is a team-admin right: the owner OR a workspace admin may rename the
  // assistant (a workspace admin manages the shared assistant roster). Mirrors
  // the PATCH gate in packages/api/src/routes/assistants.ts. The rest of this
  // tab (Channel Models, Team, Danger Zone) stays owner-only.
  const canRename = role === "owner" || role === "admin";
  // Primary assistants anchor their workspace and cannot be deleted
  // (server enforces via 409 primary_not_deletable in
  // packages/api/src/routes/assistants.ts). Surface that up front
  // rather than letting the user type-to-confirm into a rejected call.
  const isPrimary = kind === "primary";

  return (
    <div className="space-y-8">
      {/* Feedback toast */}
      {feedback && (
        <div
          className={`text-[13px] px-4 py-2.5 rounded-lg border ${
            feedback.type === "success"
              ? "border-primary/30 bg-primary/10 text-primary"
              : "border-destructive/30 bg-destructive/10 text-destructive"
          }`}
        >
          {feedback.message}
        </div>
      )}

      {/* General */}
      <Section title={t.assistant.settings.generalTitle} description={t.assistant.settings.generalDesc}>
        <div className="px-5 py-4 space-y-3">
          <div>
            <label className="text-[12px] font-medium text-muted-foreground block mb-1.5">
              {t.assistant.settings.name}
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={!canRename}
                maxLength={100}
                className="flex-1 bg-muted/50 border border-border rounded-lg px-3 py-2 text-[16px] md:text-[14px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
              />
              {canRename && (
                <button
                  onClick={saveName}
                  disabled={saving === "name" || !name.trim() || name.trim() === assistantName}
                  className="px-3 py-2 text-[13px] font-medium rounded-lg bg-action text-action-foreground hover:bg-action/80 disabled:opacity-50 disabled:pointer-events-none transition-colors"
                >
                  {saving === "name" ? t.assistant.settings.saving : t.assistant.settings.save}
                </button>
              )}
            </div>
          </div>
        </div>
      </Section>

      {/* Charter — the one identity item (migration 418). Mission / audience /
          what-good-looks-like are owner-only (they define what the assistant
          IS); instructions stay open to any member who can access the
          assistant (the pre-418 collaborative right). Mirrors the API rule in
          packages/api/src/routes/assistants.ts PATCH handler. */}
      <Section title={t.assistant.settings.charterTitle} description={t.assistant.settings.charterDesc}>
        <div className="px-5 py-4 space-y-3">
          {!loaded ? (
            // Field-shaped placeholders: the card keeps the height the form
            // will take, so nothing below it moves when the read lands.
            <div className="space-y-4" aria-busy="true" data-testid="assistant-charter-skeleton">
              {["h-10", "h-10", "h-24", "h-32"].map((h, i) => (
                <div key={i} className="space-y-1.5">
                  <Skeleton className="h-3 w-24" />
                  <Skeleton className={cn("w-full rounded-lg", h)} />
                </div>
              ))}
            </div>
          ) : (
            <>
              <div>
                <label className="text-[12px] font-medium text-muted-foreground block mb-1.5">
                  {t.assistant.settings.charterMission}
                </label>
                <input
                  type="text"
                  value={charter.mission}
                  onChange={(e) => setCharter({ ...charter, mission: e.target.value })}
                  disabled={!isOwner}
                  maxLength={300}
                  placeholder={t.assistant.settings.charterMissionPlaceholder}
                  className="w-full bg-muted/50 border border-border rounded-lg px-3 py-2 text-[16px] md:text-[14px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
                />
                <p className="text-[11px] text-muted-foreground mt-1.5">{t.assistant.settings.charterMissionHint}</p>
              </div>
              <div>
                <label className="text-[12px] font-medium text-muted-foreground block mb-1.5">
                  {t.assistant.settings.charterAudience}
                </label>
                <input
                  type="text"
                  value={charter.audience}
                  onChange={(e) => setCharter({ ...charter, audience: e.target.value })}
                  disabled={!isOwner}
                  maxLength={500}
                  placeholder={t.assistant.settings.charterAudiencePlaceholder}
                  className="w-full bg-muted/50 border border-border rounded-lg px-3 py-2 text-[16px] md:text-[14px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
                />
              </div>
              <div>
                <label className="text-[12px] font-medium text-muted-foreground block mb-1.5">
                  {t.assistant.settings.charterSuccess}
                </label>
                <textarea
                  value={charter.success}
                  onChange={(e) => setCharter({ ...charter, success: e.target.value })}
                  disabled={!isOwner}
                  maxLength={2000}
                  rows={3}
                  placeholder={t.assistant.settings.charterSuccessPlaceholder}
                  className="w-full bg-muted/50 border border-border rounded-lg px-3 py-2.5 text-[16px] md:text-[14px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50 resize-y"
                />
              </div>
              <div>
                <label className="text-[12px] font-medium text-muted-foreground block mb-1.5">
                  {t.assistant.settings.charterInstructions}
                </label>
                <textarea
                  value={charter.instructions}
                  onChange={(e) => setCharter({ ...charter, instructions: e.target.value })}
                  maxLength={10000}
                  rows={6}
                  placeholder={t.assistant.settings.charterInstructionsPlaceholder}
                  className="w-full bg-muted/50 border border-border rounded-lg px-3 py-2.5 text-[16px] md:text-[14px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50 resize-y min-h-[120px]"
                />
                <span className="text-[11px] text-muted-foreground">
                  {charter.instructions.length.toLocaleString()} / 10,000
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[11px] text-muted-foreground">
                  {t.assistant.settings.charterOwnerOnlyHint}
                </span>
                <button
                  onClick={saveCharter}
                  disabled={saving === "charter" || !charterDirty}
                  className="px-3 py-2 text-[13px] font-medium rounded-lg bg-action text-action-foreground hover:bg-action/80 disabled:opacity-50 disabled:pointer-events-none transition-colors"
                >
                  {saving === "charter" ? t.assistant.settings.saving : t.assistant.settings.save}
                </button>
              </div>
            </>
          )}
        </div>
      </Section>

      <Section title={t.assistant.settings.playbookTitle} description={t.assistant.settings.playbookDesc}>
        <div className="px-5 py-4 space-y-4">
          {playbook === null ? (
            settings.loading || settings.revalidating ? (
              <div aria-busy="true">
                <Skeleton className="h-4 w-48 max-w-full" />
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[13px] text-muted-foreground">{t.assistant.settings.playbookReadFailed}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void settings.refresh()}
                  className="min-h-11 md:min-h-0"
                >
                  {t.assistant.settings.playbookRetry}
                </Button>
              </div>
            )
          ) : playbook.filter((r) => r.status !== "rejected").length === 0 ? (
            <p className="text-[13px] text-muted-foreground">{t.assistant.settings.playbookEmpty}</p>
          ) : (
            <>
              {playbook.some((r) => r.status === "suggested") && (
                <div className="space-y-2">
                  <div className="text-[12px] font-medium text-muted-foreground">
                    {t.assistant.settings.playbookSuggested}
                  </div>
                  <div className="divide-y divide-border">
                  {playbook.filter((r) => r.status === "suggested").map((r) => (
                    <DecisionPlaybookRuleCard
                      key={r.id}
                      rule={r}
                      canDecide={isOwner || (r.createdBy === "decision_reflection" && r.appliesToUserId !== null)}
                      deciding={decidingRule === r.id}
                      onDecision={(decision) => void decideRule(r.id, decision)}
                    />
                  ))}
                  </div>
                </div>
              )}
              {playbook.some((r) => r.status === "active") && (
                <div className="space-y-2">
                  <div className="text-[12px] font-medium text-muted-foreground">
                    {t.assistant.settings.playbookActive}
                  </div>
                  <div className="divide-y divide-border">
                  {playbook.filter((r) => r.status === "active").map((r) => (
                    <DecisionPlaybookRuleCard
                      key={r.id}
                      rule={r}
                      canDecide={isOwner || (r.createdBy === "decision_reflection" && r.appliesToUserId !== null)}
                      deciding={decidingRule === r.id}
                      onDecision={(decision) => void decideRule(r.id, decision)}
                    />
                  ))}
                  </div>
                </div>
              )}
              {playbook.some((r) => r.status === "retired") && (
                <div className="space-y-2">
                  <div className="text-[12px] font-medium text-muted-foreground">
                    {t.assistant.settings.playbookRetired}
                  </div>
                  <div className="divide-y divide-border">
                  {playbook.filter((r) => r.status === "retired").map((r) => (
                    <DecisionPlaybookRuleCard
                      key={r.id}
                      rule={r}
                      canDecide={false}
                      deciding={false}
                      onDecision={() => {}}
                    />
                  ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </Section>

      {/* Default model tier — the tier for surfaces that carry no channel
          routing row (the official Telegram / WhatsApp bots), and the seed for
          a newly connected channel. A connected channel's tier is edited in
          Studio > Channels; the public API + chat link have their own tier on
          the API tab; the chat composer still overrides per message. */}
      <Section
        title={t.assistant.settings.defaultModelTitle}
        description={t.assistant.settings.defaultModelDesc}
      >
        <ModelTierRow
          label={t.assistant.settings.defaultModelLabel}
          value={defaultModel}
          onChange={(v) => saveDefaultModelAlias(v)}
          disabled={!isOwner}
          saving={savingModel}
          plan={workspacePlan}
        />
      </Section>

      {currentTeamId ? (
        <Section title={t.contextScope.assistantContextTitle} description={t.contextScope.assistantContextDescription}>
          <AssistantContextSettings
            workspaceId={currentTeamId}
            assistantId={assistantId}
            canManage={isOwner || role === "admin"}
          />
        </Section>
      ) : null}

      {/* Team */}
      {isOwner && (
        <Section title={t.assistant.settings.teamTitle} description={t.assistant.settings.teamDesc}>
          <div className="px-5 py-4 space-y-3">
            {currentTeamId ? (
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className="w-7 h-7 rounded-lg bg-primary/10 flex items-center justify-center text-[11px] font-bold text-primary">
                    {(currentTeamName ?? "T").charAt(0).toUpperCase()}
                  </div>
                  <span className="text-[14px] font-medium">{currentTeamName ?? t.assistant.settingsTab.teamFallback}</span>
                </div>
                <button
                  onClick={handleRemoveFromTeam}
                  className="text-[13px] text-muted-foreground hover:text-destructive transition-colors"
                >
                  {t.assistant.settings.removeFromWorkspace}
                </button>
              </div>
            ) : (
              <>
                {!showTeamPicker ? (
                  <button
                    onClick={handleShowTeamPicker}
                    className="text-[13px] text-muted-foreground hover:text-foreground transition-colors"
                  >
                    {t.assistant.settings.addToTeam}
                  </button>
                ) : (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[12px] font-medium text-muted-foreground">{t.assistant.settingsTab.selectTeam}</span>
                      <button
                        onClick={() => setShowTeamPicker(false)}
                        className="text-[12px] text-muted-foreground hover:text-foreground"
                      >
                        {t.assistant.settingsTab.cancel}
                      </button>
                    </div>
                    {teamLoading ? (
                      <div className="text-[13px] text-muted-foreground">{t.settings.common.loading}</div>
                    ) : teams.length === 0 ? (
                      <div className="text-[13px] text-muted-foreground">
                        {t.assistant.settingsTab.noWorkspacesYet}{" "}
                        <a href="/teams" className="text-primary hover:underline">
                          {t.assistant.settingsTab.createOne}
                        </a>
                      </div>
                    ) : (
                      <div className="space-y-1">
                        {teams.map((team) => (
                          <button
                            key={team.id}
                            onClick={() => handleAddToTeam(team.id)}
                            className="w-full flex items-center gap-2.5 py-2 px-3 rounded-lg hover:bg-muted/50 transition-colors text-left"
                          >
                            <div className="w-6 h-6 rounded-lg bg-primary/10 flex items-center justify-center text-[10px] font-bold text-primary shrink-0">
                              {team.name.charAt(0).toUpperCase()}
                            </div>
                            <span className="text-[13px]">{team.name}</span>
                            <span className="text-[11px] text-primary ml-auto">{t.assistant.settingsTab.addToTeamButton}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </Section>
      )}

      {/* §17 — Tasks/CRM primitive grants. See docs/plans/company-brain.md §17. */}
      <PrimitiveGrantsPanel assistantId={assistantId} />

      {/* Cost section — embedded from former CostTab */}
      {deploymentCapabilities().billing ? <CostTab assistantId={assistantId} /> : null}

      {/* Danger Zone — owner only */}
      {isOwner && (
        <section>
          <div className="mb-3">
            <h2 className="text-[13px] font-semibold text-destructive tracking-tight uppercase">
              {t.assistant.settingsTab.dangerZone}
            </h2>
            <p className="text-[12px] text-muted-foreground mt-0.5">
              {t.assistant.settingsTab.dangerZoneDesc}
            </p>
          </div>
          <div className="rounded-xl border border-destructive/30 overflow-hidden">
            <div className="px-5 py-4 space-y-3">
              <div className="text-[14px] font-medium text-foreground">
                {t.assistant.settingsTab.deleteTitle}
              </div>
              {isPrimary ? (
                <p className="text-[12px] text-muted-foreground">
                  {t.assistant.settingsTab.primaryNotDeletable}
                </p>
              ) : (
                <>
                  <p className="text-[12px] text-muted-foreground">
                    {t.assistant.settingsTab.deleteDesc}
                  </p>
                  <div>
                    <label className="text-[12px] text-muted-foreground block mb-1.5">
                      {t.assistant.settingsTab.deleteConfirmLabelPrefix}{" "}
                      <span className="font-medium text-foreground">{assistantName}</span>{" "}
                      {t.assistant.settingsTab.deleteConfirmLabelSuffix}
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={deleteConfirm}
                        onChange={(e) => setDeleteConfirm(e.target.value)}
                        placeholder={assistantName}
                        className="flex-1 bg-muted/50 border border-border rounded-lg px-3 py-2 text-[16px] md:text-[14px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-destructive/50"
                      />
                      <button
                        onClick={handleDelete}
                        disabled={deleteConfirm !== assistantName || deleting}
                        className="px-3 py-2 text-[13px] font-medium rounded-lg bg-destructive/10 text-destructive hover:bg-destructive/20 disabled:opacity-50 disabled:pointer-events-none transition-colors"
                      >
                        {deleting ? t.assistant.settingsTab.deleting : t.assistant.settingsTab.deleteButton}
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

// ─── Primitive grants panel (§17 — Tasks/CRM/Configure toggles) ──
//
// Per-assistant on/off toggles for the Tasks (Q1) and CRM (Q2) primitive
// groups, plus the `configure` control-plane capability. Backed by
// `assistant_capabilities` ('tasks' / 'crm' / 'configure'). When off,
// the matching tools (saveTask, saveContact, …) are hidden from the model
// at every execution path (chat, channels, scheduling, workflow, public
// API). `configure` arms agent-driven control-plane writes (workflows,
// schedules, ingest rules, skills, connectors) for programmatic agents
// acting as this assistant; its PATCH is OWNER/ADMIN-gated server-side
// (403 for plain members). See docs/plans/company-brain.md §17.

type PrimitiveGrantCapability = "tasks" | "crm" | "goals" | "configure";
type PrimitiveGrantState = {
  capability: string;
  enabled: boolean;
  /** Which surface owns the row. Built-in primitives render their switch on
   *  the Tools tab beside the other connectors, so this panel skips them —
   *  two controls for one grant is worse than none. */
  group?: "primitive" | "admin" | "builtin" | "home-app";
};

function PrimitiveGrantsPanel({ assistantId }: { assistantId: string }) {
  const t = useT();
  const [grants, setGrants] = useState<PrimitiveGrantState[] | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ capability: string; message: string } | null>(null);

  useEffect(() => {
    authFetch(`${API_URL}/api/assistants/${assistantId}/primitive-grants`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { grants?: PrimitiveGrantState[] } | null) => {
        if (data?.grants) setGrants(data.grants);
      })
      .catch(() => {});
  }, [assistantId]);

  async function toggle(capability: string, enabled: boolean) {
    setPending(capability);
    setRowError(null);
    try {
      const res = await authFetch(
        `${API_URL}/api/assistants/${assistantId}/primitive-grants/${capability}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled }),
        },
      );
      if (res.ok) {
        const data = (await res.json()) as PrimitiveGrantState;
        setGrants((prev) =>
          prev ? prev.map((g) => (g.capability === data.capability ? data : g)) : prev,
        );
      } else if (res.status === 403) {
        setRowError({
          capability,
          message: t.assistant.settingsTab.capabilities.configureAdminOnly,
        });
      }
    } finally {
      setPending(null);
    }
  }

  if (!grants) return null;

  // Explicit copy table, NOT a ternary chain ending in `configure`. The chain
  // this replaces silently rendered every unlisted capability under the
  // "Agent configuration" label and description, which is how `goals` shipped
  // mislabelled as a second control-plane row. An unknown capability now
  // renders nothing rather than something wrong.
  const copyFor = (cap: string): { label: string; desc: string } | null => {
    const c = t.assistant.settingsTab.capabilities;
    switch (cap as PrimitiveGrantCapability) {
      case "tasks": return { label: c.tasksLabel, desc: c.tasksDesc };
      case "crm": return { label: c.crmLabel, desc: c.crmDesc };
      case "goals": return { label: c.goalsLabel, desc: c.goalsDesc };
      case "configure": return { label: c.configureLabel, desc: c.configureDesc };
      default: return null;
    }
  };

  // Built-in primitives own a switch on the Tools tab; rendering a second one
  // here would give the same grant two controls. Keyed on the server's group
  // discriminator rather than a local slug list so a new built-in cannot leak
  // into this panel by default.
  const rows = grants.filter((g) => g.group !== "builtin" && g.group !== "home-app" && copyFor(g.capability));
  if (rows.length === 0) return null;

  return (
    <section>
      <div className="mb-3">
        <h2 className="text-[13px] font-semibold text-foreground tracking-tight uppercase">
          {t.assistant.settingsTab.capabilities.title}
        </h2>
        <p className="text-[12px] text-muted-foreground mt-0.5">
          {t.assistant.settingsTab.capabilities.desc}
        </p>
      </div>
      <div className="rounded-xl border border-border overflow-hidden divide-y divide-border">
        {rows.map((g) => {
          // The `configure` row is an agent/control-plane capability, not a
          // data primitive — give it a distinct tinted treatment.
          const isControlPlane = g.capability === "configure";
          const copy = copyFor(g.capability)!;
          return (
            <div
              key={g.capability}
              className={`px-5 py-4 flex items-start justify-between gap-4 ${
                isControlPlane ? "bg-primary/[0.04] border-l-2 border-l-primary/60" : ""
              }`}
            >
              <div className="min-w-0">
                <div className="text-[14px] font-medium text-foreground">{copy.label}</div>
                <p className="text-[12px] text-muted-foreground mt-0.5">{copy.desc}</p>
                {rowError?.capability === g.capability && (
                  <p className="text-[12px] text-destructive mt-1">{rowError.message}</p>
                )}
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={g.enabled}
                disabled={pending === g.capability}
                onClick={() => toggle(g.capability, !g.enabled)}
                className={`shrink-0 relative inline-flex h-6 w-11 items-center rounded-full transition-colors disabled:opacity-50 ${
                  g.enabled ? "bg-primary" : "bg-muted"
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-background transition-transform ${
                    g.enabled ? "translate-x-6" : "translate-x-1"
                  }`}
                />
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}

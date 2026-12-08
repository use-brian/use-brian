import { publicRuntimeConfig } from "@/lib/runtime-public-config";
/**
 * Studio SDK (app-web).
 *
 * Ported from `apps/web/src/lib/api/studio.ts` (app consolidation §5a /
 * §9 #5). Originally trimmed to `listAssistants` (which backs the approvals
 * assistant-filter labels); extended for the Studio → Assistants surface
 * migration with `createAssistant`. Identical wire contract —
 * `GET /api/assistants?workspaceId=` scopes server-side, so the response
 * already contains only this workspace's assistants. Kept as its own file
 * (not imported from apps/web), same convention as `lib/api/views.ts` /
 * `lib/api/approvals.ts`.
 *
 * The full per-assistant config surface (`<AssistantDetail>` and its tabs)
 * calls `authFetch` against `/api/assistants/:id/*` directly rather than
 * routing every endpoint through this SDK, mirroring apps/web — only the
 * shared rail concerns (list + create) live here.
 */

import { SurfaceCacheEvictionError } from "@/lib/surface-cache";
import { authFetch } from "@/lib/auth-fetch";

const API_URL = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";

export type StudioAssistantSummary = {
  id: string;
  name: string;
  workspaceId: string | null;
  channels: string[];
  placementDepartmentId?: string | null;
  placementDepartmentName?: string | null;
  clearance?: string | null;
  iconSeed?: number | null;
  /** `primary` is the workspace's Brian (preselected in shared Project creation, D21). */
  kind?: string | null;
  role?: string;
};

/** A server predating directory filtering may return a broader list. */
export function readAssistantDirectory<T>(data: {purpose?: string; assistants?: T[]} | null): T[] {
  if (data?.purpose !== "directory" || !Array.isArray(data.assistants)) {
    throw new SurfaceCacheEvictionError(new Error("Assistant directory unavailable"));
  }
  return data.assistants;
}

export async function listAssistants(
  workspaceId: string,
  options?: { signal?: AbortSignal },
): Promise<StudioAssistantSummary[]> {
  // `?workspaceId=` scopes the list server-side, so the response already
  // contains only this workspace's assistants — no client-side filter.
  // The endpoint omits `channels` / `clearance`, so normalise to the SDK
  // contract here so consumers don't crash on undefined.
  const res = await authFetch(
    `${API_URL}/api/assistants?workspaceId=${encodeURIComponent(workspaceId)}`,
    {signal:options?.signal},
  );
  if (!res.ok) {
    const error = Object.assign(new Error("assistants_unavailable"), { status: res.status });
    if ([401, 403, 404].includes(res.status)) throw new SurfaceCacheEvictionError(error);
    throw error;
  }
  const data = (await res.json()) as {
    assistants?: Array<
      Partial<StudioAssistantSummary> & { id: string; name: string }
    >;
  };
  return readAssistantDirectory(data).map(normalizeAssistant);
}

/**
 * Whether the signed-in account has at least one CONNECTED connector. Drives
 * the Studio cold-start nudge in the persistent sidebar (`WorkspaceChrome`):
 * an empty connector set ≈ setup incomplete. Reads the same
 * `GET /api/connectors` list the Studio → Connectors page uses (rows carry a
 * `connected: boolean`), so the signal is a real workspace-account state, not a
 * proxy. Returns `true` defensively on any fetch error so a transient API blip
 * never *shows* the nudge to an already-set-up user (the nudge is opt-out, so
 * the safe default is "assume set up").
 */
export async function hasAnyConnectedConnector(): Promise<boolean> {
  try {
    const res = await authFetch(`${API_URL}/api/connectors`);
    if (!res.ok) return true;
    const data = (await res.json()) as {
      connectors?: Array<{ connected?: boolean }>;
    };
    if (!Array.isArray(data.connectors)) return true;
    return data.connectors.some((c) => c.connected === true);
  } catch {
    return true;
  }
}

function normalizeAssistant(
  a: Partial<StudioAssistantSummary> & { id: string; name: string },
): StudioAssistantSummary {
  return {
    id: a.id,
    name: a.name,
    placementDepartmentId: a.placementDepartmentId ?? null,
    placementDepartmentName: a.placementDepartmentName ?? null,
    workspaceId: a.workspaceId ?? null,
    channels: Array.isArray(a.channels) ? a.channels : [],
    clearance: a.clearance ?? null,
    iconSeed: typeof a.iconSeed === "number" ? a.iconSeed : null,
    kind: typeof a.kind === "string" ? a.kind : null,
    role: a.role,
  };
}

/**
 * Create a standard assistant in the given workspace. Used by the Studio
 * Assistants rail's "New assistant" action. Throws with the server's error
 * message on failure so the caller can surface it inline.
 */
export async function createAssistant(
  workspaceId: string,
  name: string,
  charter?: { mission?: string; audience?: string; success?: string; instructions?: string },
  placementDepartmentId?: string | null,
  clearance?: "public" | "internal",
): Promise<StudioAssistantSummary> {
  const hasCharter = charter && Object.values(charter).some((v) => v && v.trim());
  const res = await authFetch(
    `${API_URL}/api/workspaces/${workspaceId}/assistants`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, ...(hasCharter ? { charter } : {}), ...(placementDepartmentId ? { placementDepartmentId } : {}), ...(clearance ? { clearance } : {}) }),
    },
  );
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as {
      error?: string;
      message?: string;
    };
    throw new Error(err.message ?? err.error ?? `Create failed (${res.status})`);
  }
  const created = (await res.json()) as Partial<StudioAssistantSummary> & {
    id: string;
    name: string;
  };
  return normalizeAssistant({
    ...created,
    workspaceId: created.workspaceId ?? workspaceId,
  });
}

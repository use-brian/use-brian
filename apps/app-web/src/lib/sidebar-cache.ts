/**
 * Active-assistant viewpoint cache (app-web) — the minimal slice of
 * `apps/web/src/lib/sidebar-cache.ts` the brain surface depends on.
 *
 * Ported as part of the brain surface migration
 * (docs/architecture/features/doc.md §5a). The brain page reads
 * `getActiveAssistantId()` to scope its rows by the active assistant's
 * `clearance` (the server's `resolveBrainCtx` uses it as the visibility
 * ceiling), and subscribes via `onActiveAssistantChanged` so the list
 * re-fetches when the viewpoint changes. The detail-drawer reads it to
 * scope its entity-rollup fetches the same way.
 *
 * DEGRADED vs apps/web: web's full sidebar-cache also caches
 * sessions / assistants / usage / trial and exposes a floating-pill
 * assistant picker that *writes* the active id. app-web's brain
 * chrome has no such picker yet, so `getActiveAssistantId()` returns
 * `null` until/unless a future app-web surface writes it — which the
 * server reads as "no viewpoint cap", i.e. the brain shows every row the
 * user's own workspace clearance permits. The localStorage key + the
 * pub/sub contract are kept identical so a future app-web assistant
 * picker (or a cross-app session) drops in without changing this module.
 */

const ACTIVE_ASSISTANT_STORAGE_KEY = "active-assistant-id";

type AssistantIdListener = (id: string | null) => void;
const activeAssistantListeners = new Set<AssistantIdListener>();

export function getActiveAssistantId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(ACTIVE_ASSISTANT_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setActiveAssistantId(id: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ACTIVE_ASSISTANT_STORAGE_KEY, id);
  } catch {
    /* storage may be unavailable (private mode) — still notify subscribers */
  }
  activeAssistantListeners.forEach((fn) => fn(id));
}

export function onActiveAssistantChanged(fn: AssistantIdListener): () => void {
  activeAssistantListeners.add(fn);
  return () => {
    activeAssistantListeners.delete(fn);
  };
}

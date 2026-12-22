/** Session lifecycle signals contain identity scope, never credentials. [COMP:app-web/app-session] */
type SessionEvent = { type: "required" | "logout"; identity?: string | null };
const listeners = new Set<(event: SessionEvent) => void>();
export function subscribeSessionEvents(listener: (event: SessionEvent) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function notifySessionRequired(identity?: string | null): boolean {
  for (const listener of listeners) listener({ type: "required", identity });
  return listeners.size > 0;
}
export function notifySessionLogout(): void {
  for (const listener of listeners) listener({ type: "logout" });
}

/** Local isolation only. The server always authenticates the actual bearer. */
export function tokenSubject(token: string | null): string | null {
  try {
    const claims = JSON.parse(atob((token?.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/")));
    return typeof claims.sub === "string" && claims.sub ? claims.sub : null;
  } catch { return null; }
}

export function sessionIdentity(token: string | null, fallback?: string | null): string | null {
  const subject = tokenSubject(token) ?? fallback;
  if (!subject || typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  return JSON.stringify([params.get("app") || window.location.origin, params.get("api") || window.location.origin, subject]);
}

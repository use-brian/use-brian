/** Native outbox isolation and live replay admission. [COMP:app-web/application-authority-cache] */
import { getValidAccessToken } from "@/lib/auth-fetch";
import { tokenSubject } from "@/lib/session-events";
import { workspaceIdFromPath } from "@/lib/connector-auto-expose";
import { isDesktopAuth, usesGatewayCredentials } from "@/lib/desktop-auth-source";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/config";
import { publicRuntimeConfig } from "@/lib/runtime-public-config";
import { getUserInfo } from "@/lib/user";
import type { ViewMetadata } from "@/lib/api/views";
import type { QueuedWrite } from "./write-queue";

export type OfflineWriteAuthority = {
  viewerId: string;
  workspaceId: string;
  applicationId: "native";
  apiOrigin: string;
};

const offlineApiOrigin = () => (publicRuntimeConfig().apiUrl ?? "http://localhost:4000").replace(/\/$/, "");

/** The viewer and deployment can remain current after workspace navigation. */
export function offlineWriteIdentityIsCurrent(authority: OfflineWriteAuthority): boolean {
  return authority.viewerId === getUserInfo()?.id && authority.apiOrigin === offlineApiOrigin();
}

export function offlineWriteUnavailable(): Error {
  const locale = typeof document === "undefined" ? undefined
    : document.cookie.match(/(?:^|;\s*)locale=([^;]+)/)?.[1];
  return new Error(getDictionary(isLocale(locale) ? locale : "en").docPage.offlinePageSessionMissing);
}

/** Routing metadata only. The server authenticates every later read and mutation. */
export function currentOfflineWriteAuthority(workspaceId?: string): OfflineWriteAuthority | null {
  const viewerId = getUserInfo()?.id;
  // The bundled renderer (and its dev server) routes after #, not in the
  // outer file pathname. Browser fragments remain page-local anchors.
  const activePath = typeof window === "undefined" ? "" : isDesktopAuth()
    ? window.location.hash.slice(1).split(/[?#]/, 1)[0] : window.location.pathname;
  const activeWorkspace = workspaceIdFromPath(activePath);
  const workspace = workspaceId ?? activeWorkspace;
  if (!viewerId || !workspace || activeWorkspace && activeWorkspace !== workspace) return null;
  return { viewerId, workspaceId: workspace, applicationId: "native",
    apiOrigin: offlineApiOrigin() };
}

export function sameOfflineWriteAuthority(a: OfflineWriteAuthority | undefined | null,
  b: OfflineWriteAuthority | undefined | null): boolean {
  return !!a && !!b && a.viewerId === b.viewerId && a.workspaceId === b.workspaceId
    && a.applicationId === b.applicationId && a.apiOrigin === b.apiOrigin;
}

export function offlineWriteQueueKey(authority: OfflineWriteAuthority): string {
  return `offline:write-queue:v2:${[authority.apiOrigin, authority.viewerId, authority.workspaceId,
    authority.applicationId].map(encodeURIComponent).join(":")}`;
}

export class MetadataConflict extends Error {}

/** This fixed native route catalog is the same metadata mutation path as online editing. */
type NativeMetadataMutation =
  | { kind: "view.rename"; id: string; body: { name: string } }
  | { kind: "view.icon"; id: string; body: { icon: string | null } }
  | { kind: "view.fullWidth"; id: string; body: { fullWidth: boolean } }
  | { kind: "view.clearance"; id: string; body: { clearance: "public" | "internal" | "confidential" } };
function mutation(op: QueuedWrite): NativeMetadataMutation {
  const payload = op.payload;
  if (!payload || typeof payload !== "object" || !("id" in payload) || typeof payload.id !== "string") throw offlineWriteUnavailable();
  const value = payload as Record<string, unknown>;
  switch (op.kind) {
    case "view.rename": if (typeof value.name === "string") return { kind: op.kind, id: payload.id, body: { name: value.name } }; break;
    case "view.icon": if (value.icon === null || typeof value.icon === "string") return { kind: op.kind, id: payload.id, body: { icon: value.icon } }; break;
    case "view.fullWidth": if (typeof value.fullWidth === "boolean") return { kind: op.kind, id: payload.id, body: { fullWidth: value.fullWidth } }; break;
    case "view.clearance": if (value.clearance === "public" || value.clearance === "internal" || value.clearance === "confidential")
      return { kind: op.kind, id: payload.id, body: { clearance: value.clearance } }; break;
  }
  throw offlineWriteUnavailable();
}

/**
 * Fresh server admission, then a single pinned-session dispatch. No cached page,
 * client receipt or transparent account-refresh retry can authorize the write.
 */
export async function prepareQueuedMetadataWrite(op: QueuedWrite): Promise<() => Promise<ViewMetadata>> {
  const authority = op.authority;
  if (!authority || !sameOfflineWriteAuthority(authority, currentOfflineWriteAuthority())) throw offlineWriteUnavailable();
  const request = mutation(op), session = await pinOfflineWriteSession(authority);
  const response = await session.request(`/api/views/${encodeURIComponent(request.id)}`);
  if (!response.ok) throw offlineWriteUnavailable();
  const page: unknown = await response.json();
  session.assertCurrent();
  if (!page || typeof page !== "object" || !("id" in page) || page.id !== request.id
    || !("workspaceId" in page) || page.workspaceId !== authority.workspaceId) throw offlineWriteUnavailable();
  const field = Object.keys(request.body)[0] as NonNullable<QueuedWrite["base"]>["field"];
  const actual = (page as Record<string, unknown>)[field] ?? null;
  const desired = (request.body as Record<string, unknown>)[field];
  if (op.effect === "uncertain" && actual === desired) return async () => page as ViewMetadata;
  if (op.effect === "uncertain" && (page as Record<string, unknown>).offlineMetadataCas !== true) throw new MetadataConflict("Server cannot reconcile conditional writes");
  if (op.effect === "uncertain" && !op.base) throw new MetadataConflict("Unbound historical write");
  if (op.base && actual !== op.base.value) throw new MetadataConflict("Remote metadata changed");
  op.base ??= { field, value: actual as string | boolean | null };
  const pinned = session;
  const conditional: PinnedOfflineSession = { ...pinned, request: async (path, init) => {
    const headers = new Headers(init?.headers);
    headers.set("X-Brian-Metadata-Base", encodeURIComponent(JSON.stringify(op.base)));
    const response = await pinned.request(path, { ...init, headers });
    if (response.status === 409) throw new MetadataConflict("Remote metadata changed");
    return response;
  } };
  // Resolve the fixed SDK executors before the caller durably claims an effect.
  const { renameView, setViewIcon, setViewFullWidth, setViewClearance } = await import("@/lib/api/views");
  session.assertCurrent();
  return async () => {
    session.assertCurrent();
    const result = request.kind === "view.rename" ? await renameView(request.id, request.body.name, conditional)
      : request.kind === "view.icon" ? await setViewIcon(request.id, request.body.icon, conditional)
      : request.kind === "view.fullWidth" ? await setViewFullWidth(request.id, request.body.fullWidth, conditional)
      : await setViewClearance(request.id, request.body.clearance, conditional);
    session.assertCurrent();
    if (result.id !== request.id || result.workspaceId !== authority.workspaceId) throw offlineWriteUnavailable();
    return result;
  };
}

/** One native invocation's bearer, never a reusable authorization receipt. */
export type PinnedOfflineSession = {
  readonly authority: Readonly<OfflineWriteAuthority>;
  assertCurrent: () => void;
  bearer: () => string;
  request: (path: string, init?: RequestInit) => Promise<Response>;
};

/** Bind refresh, fetch and reconnect callbacks to the intent's original actor. */
export async function pinOfflineWriteSession(raw: OfflineWriteAuthority): Promise<PinnedOfflineSession> {
  const authority = Object.freeze(structuredClone(raw));
  if (!sameOfflineWriteAuthority(authority, currentOfflineWriteAuthority(authority.workspaceId))) throw offlineWriteUnavailable();
  const token = await getValidAccessToken();
  const assertCurrent = () => {
    if (!token || tokenSubject(token) !== authority.viewerId
      || !sameOfflineWriteAuthority(authority, currentOfflineWriteAuthority(authority.workspaceId))) throw offlineWriteUnavailable();
  };
  assertCurrent();
  const credentials = usesGatewayCredentials() ? "include" : "omit";
  return Object.freeze({ authority, assertCurrent,
    bearer: () => { assertCurrent(); return token!; },
    request: async (path: string, init?: RequestInit) => {
      assertCurrent();
      // Empty API URL means a same-origin deployment. Resolve only at dispatch
      // so existing drafts and recovery journals retain their authority keys.
      const base = authority.apiOrigin || window.location.origin;
      const url = new URL(`${base}${path}`);
      const root = new URL(`${base}/api/`);
      if (!path.startsWith("/api/") || !["https:", "http:"].includes(url.protocol) ||
          url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) throw offlineWriteUnavailable();
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${token}`);
      const response = await fetch(url.href, { ...init, signal: init?.signal ?? AbortSignal.timeout(15_000), headers, credentials, redirect: "error", cache: "no-store" });
      assertCurrent();
      return response;
    },
  });
}

/** Local routing/isolation metadata only; computing a key grants no read access. */
export function offlinePageDocumentKey(pageId: string, authority: OfflineWriteAuthority | null = currentOfflineWriteAuthority()): string | null {
  return authority ? `doc-page-v2:${[authority.apiOrigin, authority.viewerId, authority.workspaceId,
    authority.applicationId, pageId].map(encodeURIComponent).join(":")}` : null;
}

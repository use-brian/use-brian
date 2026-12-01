"use client";


import { AttendedSourceSetup } from "@/components/connectors/attended-source-setup";
import { publicRuntimeConfig } from "@/lib/runtime-public-config";
/**
 * Studio -> Connectors (app-web) — the master-detail connectors surface.
 *
 * Ported from `apps/web/src/app/(app)/studio/connectors/page.tsx`
 * (app consolidation §9 #5), redesigned 2026-06-11 from a one-at-a-time
 * accordion into a master-detail: a rail grouping every connector by sharing
 * state (in display order: Shared with workspace / Available in this
 * workspace / Personal / Available — workspace-active groups first,
 * `lib/connector-groups.ts`; Available defaults to the featured four and
 * sends every other not-yet-connected row to the directory marketplace;
 * plus an always-on Built-in group for
 * first-party workspace primitives like Workspace Files, which carry no
 * connect/disconnect state), with the selected connector's management panel
 * beside it. Ordinary OAuth/PAT/custom connectors start personal and
 * auto-expose to the active workspace when connected (solo included).
 * Workspace storage bindings and transferred connectors are workspace-owned
 * and render their clearance-gated management panel instead of personal
 * expose / transfer controls. See
 * docs/architecture/integrations/mcp.md → "Unified connectors — the
 * master-detail Studio surface".
 *
 * app-web deltas vs apps/web:
 *   - `active` comes from the app-web `useWorkspaces()` adapter (route-
 *     derived id + fetched workspace list); the Studio layout mounts
 *     `useWorkspaceFetch` so `active.memberCount` resolves (the share
 *     control gates on shared-vs-solo, keyed on member count).
 *   - The per-assistant-permissions link is workspace-scoped
 *     (`/w/[workspaceId]/studio/assistants?...`).
 *   - `OFFICIAL_OAUTH_SCOPES` is the local mirror (app-web has no
 *     `@use-brian/shared` dep). Every user-facing string flows through
 *     `useT()`.
 *
 * INFRA NOTE (connector OAuth env): OAuth connect paths build provider URLs in
 * the browser from the allowlisted runtime public config and rely on the server
 * callback routes `/api/auth/callback/{google-connector,notion,fathom}`
 * (workspace-aware via `state`). Missing metadata produces an empty client id.
 * PAT connectors
 * (GitHub) and custom MCP servers need no OAuth. See
 * docs/architecture/platform/deployment.md → "Turbo strict env mode".
 *
 * Rendered inside the Studio full-page layout, NOT the doc three-column
 * page shell (consolidation §9 #5).
 *
 * [COMP:app-web/studio-connectors]
 */

import { useState, useEffect, useCallback, useRef } from "react";
import Link from "next/link";
import { Check, Download, FolderOpen, Pencil, Upload, X } from "lucide-react";
import { authFetch } from "@/lib/auth-fetch";
import { BrowseDirectory } from "./browse-directory";
import { useConnectorsList } from "./use-connectors-list";
import type { Connector } from "@/lib/api/connectors";
import { RailSurfaceSkeleton } from "@/components/chrome/surface-skeleton";
import { BackButton } from "@/components/ui/back-button";
import { isPhoneViewport } from "@/lib/viewport";
import { resolveDirectoryConnectRow } from "@/lib/connector-directory-connect";
import { DrivePicker, type PickedFile } from "@/components/drive-picker";
import { ConnectorToolList, type ToolPolicy } from "@/components/connectors/connector-tool-list";
import { ConnectorIcon } from "@/components/connectors/connector-icon";
import { ConnectorHealthStatus } from "@/components/connectors/connector-health-status";
import { SensitivityBadge } from "@/components/sensitivity-badge";
import { AddConnectorMenu } from "@/components/connectors/add-connector-menu";
import { StudioTopbarActions } from "@/components/studio/studio-topbar";
import { PreflightHeadersSection } from "@/components/connectors/preflight-headers-section";
import { readPreflightHeaders } from "@/lib/connector-preflight-headers";
import { ActorIdentityToggle } from "@/components/connectors/actor-identity-toggle";
import { MediaTokenToggle } from "@/components/connectors/media-token-toggle";
import { ImapSyncPanel } from "@/components/connectors/imap-sync-panel";
import { useWorkspaces } from "@/contexts/workspace-context";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import {
  curateAvailableConnectors,
  groupConnectors,
} from "@/lib/connector-groups";
import { connectorRemovalConfirmationModel } from "@/lib/connector-removal-confirmation";
import {
  isPatConnector,
  resolveConnectorAddAnotherFlow,
} from "@/lib/connector-add-another";
import { cn } from "@/lib/utils";
import {
  configTarget,
  connectorHasWorkspaceContext,
  type ConfigTarget,
} from "@/lib/connector-config-target";
import { msGraphFixedTenant, GDRIVE_BYO_OAUTH_SCOPES, OFFICIAL_OAUTH_SCOPES, OFFICIAL_CONNECTOR_TOOLS, type ConnectorAuthType } from "@use-brian/shared/builtin-connectors";
import { BUILTIN_PRIMITIVE_CONNECTOR_IDS, OFFICIAL_CONNECTORS } from "@use-brian/shared/connector-registry";
import { useT } from "@/lib/i18n/client";
import { resolveAutoExpose, type AutoExposeArm } from "@/lib/connector-auto-expose";
import { buildConnectorState, parseConnectorAuthorizationContinuation } from "@/lib/connector-oauth-state";
import { armConnectorOauthState } from "@/lib/oauth-state-cookie";
import { desktopBridge } from "@/lib/desktop-auth-source";
import {
  buildMsGraphAuthorizeUrl,
  msGraphScopes,
  shouldCollectWorkspaceMsGraphApp,
} from "@/lib/msgraph-oauth";
import { normalizeShopifyShopDomain, isShpssPrefixed } from "@/lib/shopify-domain";
import {
  buildCustomConnectorPayload,
  type ConnectorAuthFormError,
  type CurrentConnectorAuth,
} from "@/lib/connector-auth-form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {ShopifySetupGate,ShopifySetupResume} from "@/components/connectors/shopify-reviewed-setup";
import { ConnectorContextBinding } from "@/components/context/connector-context-binding";
import { TeamsArchivePicker } from "@/components/connectors/teams-archive-picker";
import { ConnectorDepartmentBadge } from "@/components/connectors/connector-department-badge";

const API_URL = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";
const GOOGLE_CLIENT_ID = publicRuntimeConfig().googleClientId;
const NOTION_CLIENT_ID = publicRuntimeConfig().notionClientId;
const FATHOM_CLIENT_ID = publicRuntimeConfig().fathomClientId;
const FATHOM_AUTHORIZE_URL = publicRuntimeConfig().fathomAuthorizeUrl;
// NOTE: there is deliberately no MSGRAPH_CLIENT_ID here either. The Entra app
// for Microsoft Teams is resolved SERVER-side per workspace (the workspace's
// own registration first, then deployment config), because a build-time env
// var cannot express "this workspace uses its own app". The connect handler
// asks GET /api/connectors/msgraph/app-credentials and uses what it returns.
// See docs/architecture/integrations/msgraph.md -> "Auth".
// NOTE: there is deliberately no SHOPIFY_CLIENT_ID here. Shopify connects by
// pasted Admin API token only; the OAuth flow is built but not offered (see
// docs/architecture/integrations/shopify.md → "Auth model"). Re-enabling means
// restoring the authorize-URL branch AND the env vars, not just the env vars.

/**
 * Frontend shortcut: build the OAuth authorize URL client-side when the page
 * needs to redirect directly. The backend `POST /connectors/:id/connect`
 * returns the same URL (with `userinfo.email` prepended) — use it when the
 * request already has an auth context.
 */
const OAUTH_SCOPES_WITH_EMAIL: Record<string, string[]> = Object.fromEntries(
  Object.entries(OFFICIAL_OAUTH_SCOPES).map(([id, scopes]) => [
    id,
    ["https://www.googleapis.com/auth/userinfo.email", ...scopes],
  ]),
);

/**
 * OAuth connectors whose DESKTOP connect is routed through the Electron shell's
 * loopback flow (docs/plans/desktop-connector-oauth-return.md). Google + Notion
 * are wired; Fathom is intentionally absent (its store path is unwired), so on
 * desktop it falls through to the normal web redirect like the web app.
 */
const DESKTOP_OAUTH_CONNECTORS = new Set(["gcal", "gmail", "gdrive", "notion"]);

/**
 * First-party workspace primitives (Workspace Files / Office / Computer Use).
 * No connect/disconnect and no account: they are switched on or off per
 * assistant by the capability grant, from that assistant's Tools tab. This
 * page is workspace-scoped, so it shows a neutral "Built-in" pill rather than
 * a state it cannot represent (one assistant may have it, another may not).
 * Derived from the registry (never a hardcoded slug list); the `custom`
 * guard keeps a slug-colliding custom MCP row out of the bucket.
 */
function isBuiltinPrimitive(c: { id: string; custom?: boolean }): boolean {
  return !c.custom && BUILTIN_PRIMITIVE_CONNECTOR_IDS.has(c.id);
}

/** Built-in connectors that have a configurable settings tab. */
const CONFIGURABLE_CONNECTORS = new Set(["gcal", "gdrive", "cli"]);


/** Storage bindings route Workspace Files bytes and expose no tools of their own. */
const STORAGE_CONNECTOR_IDS = new Set(
  OFFICIAL_CONNECTORS.filter((connector) => connector.tags.includes("storage")).map((connector) => connector.id),
);

/**
 * Which Entra app a Microsoft Teams connect will actually use, as answered by
 * `GET /api/connectors/msgraph/app-credentials`.
 *
 * `configured` is deliberately a SERVER answer: it depends on deployment
 * config the browser cannot see, so the page must ask rather than infer it
 * from an env var. Never carries the client secret - only the client id, which
 * is public and rides in the authorize URL.
 */
type MsGraphAppStatus = {
  configured: boolean;
  source: "workspace" | "deployment" | null;
  clientId: string | null;
  tenantId: string | null;
  /** True when this workspace owns the registration, i.e. it can be replaced or removed. */
  workspaceOwned: boolean;
  updatedAt: string | null;
};

type MsGraphConsent = { clientId: string; tenant?: string | null; opts?: ConnectorConnectOptions | null };

type ConnectorConnectOptions = {
  chatOnly?: boolean;
  addAnother?: boolean;
  instanceId?: string;
  /** Catalog Connect should collect a workspace app instead of using deployment fallback. */
  preferWorkspaceApp?: boolean;
};

// `Connector` (the row shape) lives in `lib/api/connectors.ts` beside the
// list fetch, so the intent prefetch and this page read the same contract.

/** Current scope revision for each OAuth connector. Bump when scopes change. */
const CURRENT_SCOPE_VERSION: Record<string, number> = {
  gdrive: 2,
};

type ToolPermission = {
  name: string;
  description: string;
  classification: "read" | "write" | "destructive" | "unknown";
  policy: "allow" | "ask" | "block";
};

type WorkspaceToolCatalogItem = Omit<ToolPermission, "policy">;

/** Connector visibility clearance tier — mirrors the server's SensitivityTier. */
type SensitivityTier = "public" | "internal" | "confidential";

function getTransportLabel(url?: string): string {
  if (!url) return "";
  if (url.endsWith("/sse") || url.includes("/sse?")) return "SSE";
  if (url.endsWith("/mcp") || url.includes("/mcp?")) return "Streamable HTTP";
  return "HTTP";
}

/**
 * Stable per-row identity. With multi-instance, several rows share the same
 * provider slug (`id`), so UI state (expanded / connecting) and optimistic
 * updates key on the connector_instance UUID when present, falling back to the
 * slug for never-connected built-in placeholders.
 */
function rowId(c: { connectorInstanceId?: string; id: string }): string {
  return c.connectorInstanceId ?? c.id;
}

/** True when `x` is the same row as `c` (instance UUID if known, else slug). */
function isSameRow(x: Connector, c: Connector): boolean {
  return c.connectorInstanceId
    ? x.connectorInstanceId === c.connectorInstanceId
    : x.id === c.id && !x.connectorInstanceId;
}

// ── Google Drive authorized files ──────────────────────────────
//
// Under the drive.file scope the assistant can only touch files the user has
// explicitly picked. This panel shows the picked set and lets the user add
// more (via the Google Picker) or remove access to individual files.

type AuthorizedFile = { id: string; name: string; mimeType: string; addedAt: string };

const AUTHORIZED_FILES_PAGE_SIZE = 20;

type GDriveTab = "docs" | "sheets" | "slides" | "other";

const TAB_MIMES: Record<Exclude<GDriveTab, "other">, string> = {
  docs: "application/vnd.google-apps.document",
  sheets: "application/vnd.google-apps.spreadsheet",
  slides: "application/vnd.google-apps.presentation",
};

function tabForMime(mimeType: string): GDriveTab {
  if (mimeType === TAB_MIMES.docs) return "docs";
  if (mimeType === TAB_MIMES.sheets) return "sheets";
  if (mimeType === TAB_MIMES.slides) return "slides";
  return "other";
}

function GDriveAuthorizedFiles({ connectorInstanceId }: { connectorInstanceId?: string }) {
  const t = useT();
  const gd = t.settings.connectors.gdrivePanel;
  const [files, setFiles] = useState<AuthorizedFile[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [tab, setTab] = useState<GDriveTab>("docs");

  function mimeLabel(mimeType: string): string {
    if (mimeType === "application/vnd.google-apps.document") return gd.mimeDoc;
    if (mimeType === "application/vnd.google-apps.spreadsheet") return gd.mimeSheet;
    if (mimeType === "application/vnd.google-apps.presentation") return gd.mimeSlides;
    if (mimeType === "application/pdf") return gd.mimePdf;
    if (mimeType.startsWith("image/")) return gd.mimeImage;
    return gd.mimeFile;
  }

  // Per-service tabs filter a single fetched list in-memory.
  // Backend route caps `limit` at 200; fetch up to that — if a user has more,
  // we show a one-line banner and defer to backend filtering as a follow-up.
  const FETCH_LIMIT = 200;

  const fetchAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await authFetch(
        `${API_URL}/api/connectors/gdrive/authorized-files?limit=${FETCH_LIMIT}&offset=0`,
      );
      if (!res.ok) throw new Error(gd.loadFailed);
      const data = (await res.json()) as { files: AuthorizedFile[]; total: number };
      setFiles(data.files);
      setTotal(data.total);
    } catch (err) {
      setError(err instanceof Error ? err.message : gd.unknownError);
    } finally {
      setLoading(false);
    }
  }, [gd.loadFailed, gd.unknownError]);

  useEffect(() => {
    fetchAll();
  }, [fetchAll]);

  const handlePicked = useCallback(
    async (picked: PickedFile[]) => {
      try {
        const res = await authFetch(`${API_URL}/api/connectors/gdrive/authorized-files`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ files: picked }),
        });
        if (!res.ok) throw new Error(gd.saveFailed);
        await fetchAll();
        // Jump to the tab matching the first picked file so the user sees it.
        const first = picked[0];
        if (first?.mimeType) setTab(tabForMime(first.mimeType));
        setPage(0);
      } catch (err) {
        setError(err instanceof Error ? err.message : gd.unknownError);
      }
    },
    [fetchAll, gd.saveFailed, gd.unknownError],
  );

  async function handleRemove(id: string) {
    setRemovingId(id);
    try {
      const res = await authFetch(
        `${API_URL}/api/connectors/gdrive/authorized-files/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      );
      if (!res.ok) throw new Error(gd.removeFailed);
      setFiles((prev) => prev.filter((f) => f.id !== id));
      setTotal((tt) => Math.max(0, tt - 1));
    } catch (err) {
      setError(err instanceof Error ? err.message : gd.unknownError);
    } finally {
      setRemovingId(null);
    }
  }

  // Reset local page when switching tabs so users don't land on an empty page.
  useEffect(() => { setPage(0); }, [tab]);

  const filesByTab: Record<GDriveTab, AuthorizedFile[]> = {
    docs: files.filter((f) => f.mimeType === TAB_MIMES.docs),
    sheets: files.filter((f) => f.mimeType === TAB_MIMES.sheets),
    slides: files.filter((f) => f.mimeType === TAB_MIMES.slides),
    other: files.filter((f) =>
      f.mimeType !== TAB_MIMES.docs &&
      f.mimeType !== TAB_MIMES.sheets &&
      f.mimeType !== TAB_MIMES.slides,
    ),
  };
  const visibleFiles = filesByTab[tab];
  const pageFiles = visibleFiles.slice(
    page * AUTHORIZED_FILES_PAGE_SIZE,
    page * AUTHORIZED_FILES_PAGE_SIZE + AUTHORIZED_FILES_PAGE_SIZE,
  );
  const pageCount = Math.max(1, Math.ceil(visibleFiles.length / AUTHORIZED_FILES_PAGE_SIZE));
  const truncated = total > files.length;

  const emptyTabLabel =
    tab === "docs" ? gd.emptyDocs
      : tab === "sheets" ? gd.emptySheets
        : tab === "slides" ? gd.emptySlides
          : gd.emptyOther;

  return (
    <div className="space-y-4 py-1">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[13px] font-medium">{gd.title}</div>
          <div className="text-[11px] text-muted-foreground mt-0.5">{gd.desc}</div>
        </div>
        <DrivePicker connectorInstanceId={connectorInstanceId} onPicked={handlePicked} onError={(msg) => setError(msg)}>
          {({ open, isOpening, disabled, disabledReason }) => (
            <button
              onClick={open}
              disabled={isOpening || disabled}
              title={disabledReason}
              className="text-[11px] font-medium px-3 py-1 rounded-lg bg-action text-action-foreground hover:bg-action/90 disabled:opacity-40 transition-colors shrink-0 min-h-11 sm:min-h-0"
            >
              {isOpening ? gd.opening : gd.addFromDrive}
            </button>
          )}
        </DrivePicker>
      </div>

      {error && (
        <div className="text-[11px] text-destructive bg-destructive/10 border border-destructive/30 rounded-lg px-3 py-2">
          {error}
        </div>
      )}

      {truncated && (
        <div className="text-[11px] text-amber-600 dark:text-amber-400 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
          {gd.truncated.replace("{shown}", String(files.length)).replace("{total}", String(total))}
        </div>
      )}

      {/* Service tabs — filter by mime type. No backend changes; all files
          come from a single fetch and are partitioned client-side. */}
      <div className="flex gap-0 border-b border-border">
        {([
          { id: "docs", label: gd.tabDocs },
          { id: "sheets", label: gd.tabSheets },
          { id: "slides", label: gd.tabSlides },
          { id: "other", label: gd.tabOther },
        ] as const).map(({ id, label }) => {
          const count = filesByTab[id].length;
          if (id === "other" && count === 0) return null;
          return (
            <button
              key={id}
              onClick={() => setTab(id)}
              className={`text-[11px] font-medium px-3 py-3 sm:py-1.5 border-b-2 transition-colors ${
                tab === id
                  ? "border-primary text-primary"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              {label} {count > 0 && <span className="opacity-60">({count})</span>}
            </button>
          );
        })}
      </div>

      {loading && files.length === 0 ? (
        <div className="text-[12px] text-muted-foreground text-center py-6">{gd.loading}</div>
      ) : visibleFiles.length === 0 ? (
        <div className="text-[12px] text-muted-foreground text-center py-6">
          {files.length === 0 ? gd.emptyAll : emptyTabLabel}
        </div>
      ) : (
        <div className="space-y-1.5">
          {pageFiles.map((f) => (
            <div
              key={f.id}
              className="flex items-center justify-between gap-2 bg-muted/50 rounded-lg px-3 py-2"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground bg-muted px-1.5 py-0.5 rounded shrink-0">
                    {mimeLabel(f.mimeType)}
                  </span>
                  <span className="text-[13px] font-medium truncate">{f.name}</span>
                </div>
                <div className="text-[10px] text-muted-foreground/60 mt-0.5 font-mono truncate">
                  {gd.added} {new Date(f.addedAt).toLocaleDateString()}
                </div>
              </div>
              <button
                onClick={() => handleRemove(f.id)}
                disabled={removingId === f.id}
                className="text-[11px] text-muted-foreground hover:text-destructive transition-colors shrink-0 disabled:opacity-50 min-h-11 sm:min-h-0 px-2"
              >
                {removingId === f.id ? gd.removing : gd.remove}
              </button>
            </div>
          ))}
        </div>
      )}

      {pageCount > 1 && (
        <div className="flex items-center justify-between pt-1">
          <div className="text-[11px] text-muted-foreground">
            {gd.pageOf
              .replace("{page}", String(page + 1))
              .replace("{count}", String(pageCount))
              .replace("{inTab}", String(visibleFiles.length))}
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              disabled={page === 0}
              className="text-[11px] px-2 py-1 rounded border border-border text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed transition-colors min-h-11 sm:min-h-0"
            >
              {gd.previous}
            </button>
            <button
              onClick={() => setPage((p) => p + 1)}
              disabled={page + 1 >= pageCount}
              className="text-[11px] px-2 py-1 rounded border border-border text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed transition-colors min-h-11 sm:min-h-0"
            >
              {gd.next}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

type GDriveEnrichmentStatus = {
  pending: number;
  processing: number;
  done: number;
  failed: number;
  superseded: number;
  total: number;
  lastUpdatedAt: string | null;
};

type GDriveCatalogScope = "entire_drive" | "selected_folders";
type GDriveCatalogFolder = { id: string; name: string };
type GDriveCatalogStatus = {
  configured: boolean;
  syncScope: GDriveCatalogScope | null;
  selectedFolders: GDriveCatalogFolder[];
  status: "pending" | "processing" | "done" | "failed" | null;
  estimatedFiles: number | null;
  filesSeen: number;
  filesIndexed: number;
  catalogFiles: number;
  lastError: string | null;
  nextSyncAt: string | null;
  lastCompletedAt: string | null;
};

function GDriveCatalogScopePanel(props: { workspaceId: string; connectorInstanceId: string }) {
  const t = useT();
  const copy = t.settings.connectors.gdriveCatalog;
  const [scope, setScope] = useState<GDriveCatalogScope>("entire_drive");
  const [folders, setFolders] = useState<GDriveCatalogFolder[]>([]);
  const [status, setStatus] = useState<GDriveCatalogStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const qs = new URLSearchParams({
        workspaceId: props.workspaceId,
        connectorInstanceId: props.connectorInstanceId,
      });
      const res = await authFetch(`${API_URL}/api/connectors/gdrive/catalog-status?${qs}`);
      if (res.status === 403) { setError(copy.errNotAdmin); return; }
      if (!res.ok) throw new Error(copy.errStatus);
      const next = await res.json() as GDriveCatalogStatus;
      setStatus(next);
      if (next.configured && next.syncScope) {
        setScope(next.syncScope);
        setFolders(next.selectedFolders);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.errStatus);
    } finally {
      setLoading(false);
    }
  }, [copy.errNotAdmin, copy.errStatus, props.connectorInstanceId, props.workspaceId]);

  useEffect(() => { void loadStatus(); }, [loadStatus]);
  useEffect(() => {
    if (!status || (status.status !== "pending" && status.status !== "processing")) return;
    const timer = window.setInterval(() => { void loadStatus(); }, 5_000);
    return () => window.clearInterval(timer);
  }, [loadStatus, status]);

  function addFolders(picked: PickedFile[]) {
    setError(null);
    setFolders((current) => {
      const merged = new Map(current.map((folder) => [folder.id, folder]));
      for (const file of picked) merged.set(file.id, { id: file.id, name: file.name });
      const result = [...merged.values()];
      if (result.length > 50) {
        setError(copy.errTooManyFolders);
        return result.slice(0, 50);
      }
      return result;
    });
  }

  async function estimateAndStart() {
    if (scope === "selected_folders" && folders.length === 0) {
      setError(copy.errSelectFolder);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const selectedFolders = scope === "selected_folders" ? folders : [];
      const estimateRes = await authFetch(`${API_URL}/api/connectors/gdrive/catalog-estimate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: props.workspaceId,
          connectorInstanceId: props.connectorInstanceId,
          syncScope: scope,
          selectedFolders,
        }),
      });
      if (estimateRes.status === 403) throw new Error(copy.errNotAdmin);
      if (!estimateRes.ok) throw new Error(copy.errEstimate);
      const estimate = await estimateRes.json() as { estimatedFiles: number; totalItems: number };
      const confirmed = await confirmDialog({
        title: copy.confirmTitle,
        description: copy.confirmDesc.replace("{count}", estimate.estimatedFiles.toLocaleString()),
        confirmLabel: copy.confirmBtn,
        cancelLabel: copy.cancelBtn,
      });
      if (!confirmed) return;
      const saveRes = await authFetch(`${API_URL}/api/connectors/gdrive/catalog-scope`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId: props.workspaceId,
          connectorInstanceId: props.connectorInstanceId,
          syncScope: scope,
          selectedFolders,
          estimatedFiles: estimate.estimatedFiles,
        }),
      });
      if (saveRes.status === 403) throw new Error(copy.errNotAdmin);
      if (!saveRes.ok) throw new Error(copy.errSave);
      setStatus((current) => ({
        configured: true,
        syncScope: scope,
        selectedFolders,
        status: "pending",
        estimatedFiles: estimate.estimatedFiles,
        filesSeen: 0,
        filesIndexed: 0,
        catalogFiles: current?.catalogFiles ?? 0,
        lastError: null,
        nextSyncAt: null,
        lastCompletedAt: current?.lastCompletedAt ?? null,
      }));
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.errSave);
    } finally {
      setSaving(false);
    }
  }

  const statusText = !status?.configured
    ? copy.statusNotStarted
    : status.status === "pending"
      ? copy.statusQueued.replace("{count}", String(status.estimatedFiles ?? 0))
      : status.status === "processing"
        ? copy.statusProcessing
          .replace("{seen}", String(status.filesIndexed))
          .replace("{count}", String(status.estimatedFiles ?? status.filesIndexed))
        : status.status === "done"
          ? copy.statusDone.replace("{count}", String(status.catalogFiles))
          : copy.statusFailed;

  return (
    <div className="mt-3 rounded-lg border border-border bg-muted/20 p-3 space-y-3">
      <div>
        <div className="text-[13px] font-medium">{copy.title}</div>
        <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{copy.desc}</p>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        {([
          { value: "entire_drive" as const, title: copy.entireTitle, desc: copy.entireDesc },
          { value: "selected_folders" as const, title: copy.foldersTitle, desc: copy.foldersDesc },
        ]).map((option) => (
          <button
            type="button"
            key={option.value}
            onClick={() => setScope(option.value)}
            className={cn(
              "rounded-lg border p-3 text-left transition-colors",
              scope === option.value
                ? "border-primary bg-primary/5"
                : "border-border bg-background hover:border-foreground/20",
            )}
          >
            <span className="flex items-center gap-2 text-[12px] font-medium">
              <span className={cn(
                "h-3.5 w-3.5 rounded-full border flex items-center justify-center",
                scope === option.value ? "border-primary" : "border-muted-foreground/50",
              )}>
                {scope === option.value && <span className="h-1.5 w-1.5 rounded-full bg-primary" />}
              </span>
              {option.title}
            </span>
            <span className="mt-1.5 block text-[11px] leading-relaxed text-muted-foreground">{option.desc}</span>
          </button>
        ))}
      </div>

      {scope === "selected_folders" && (
        <div className="space-y-2">
          <DrivePicker
            mode="folders"
            connectorInstanceId={props.connectorInstanceId}
            onPicked={addFolders}
            onError={setError}
          >
            {({ open, isOpening, disabled }) => (
              <button
                type="button"
                onClick={open}
                disabled={disabled || isOpening}
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-[11px] font-medium hover:bg-muted disabled:opacity-50 min-h-11 sm:min-h-0"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                {isOpening ? copy.openingPicker : copy.chooseFolders}
              </button>
            )}
          </DrivePicker>
          {folders.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {folders.map((folder) => (
                <span key={folder.id} className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted px-2 py-1 text-[11px]">
                  <span className="truncate">{folder.name}</span>
                  <button
                    type="button"
                    aria-label={copy.removeFolder.replace("{name}", folder.name)}
                    onClick={() => setFolders((current) => current.filter((item) => item.id !== folder.id))}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
          )}
          <p className="text-[10px] leading-relaxed text-amber-700 dark:text-amber-300">{copy.enforcementNote}</p>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <div className="text-[11px] text-muted-foreground">
          {loading ? copy.loadingStatus : statusText}
          {status?.lastCompletedAt && (
            <span className="ml-1">{copy.lastSynced.replace("{time}", new Date(status.lastCompletedAt).toLocaleString())}</span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void estimateAndStart()}
          disabled={saving || loading}
          className="rounded-md bg-action px-3 py-1.5 text-[11px] font-medium text-action-foreground hover:bg-action/90 disabled:opacity-50 min-h-11 sm:min-h-0"
        >
          {saving ? copy.estimatingBtn : status?.configured ? copy.updateBtn : copy.startBtn}
        </button>
      </div>
      <p className="text-[10px] leading-relaxed text-muted-foreground">{copy.progressiveNote}</p>
      {error && <p className="text-[11px] text-destructive">{error}</p>}
    </div>
  );
}

function GDriveEnrichmentImport(props: { workspaceId: string; connectorInstanceId: string }) {
  const t = useT();
  const copy = t.settings.connectors.gdriveEnrichment;
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ accepted: number; skipped: number } | null>(null);
  const [status, setStatus] = useState<GDriveEnrichmentStatus | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const qs = new URLSearchParams({
        workspaceId: props.workspaceId,
        connectorInstanceId: props.connectorInstanceId,
      });
      const res = await authFetch(`${API_URL}/api/connectors/gdrive/enrichment-status?${qs}`);
      if (res.status === 403) { setError(copy.errNotAdmin); return; }
      if (!res.ok) return;
      setStatus(await res.json() as GDriveEnrichmentStatus);
    } catch {
      // Status is advisory. Upload remains available and reports its own error.
    }
  }, [copy.errNotAdmin, props.connectorInstanceId, props.workspaceId]);

  useEffect(() => { void loadStatus(); }, [loadStatus]);
  useEffect(() => {
    if (!status || status.pending + status.processing === 0) return;
    const timer = window.setInterval(() => { void loadStatus(); }, 5_000);
    return () => window.clearInterval(timer);
  }, [loadStatus, status]);

  function downloadTemplate() {
    const template = {
      schemaVersion: 1,
      source: "google-drive",
      files: [{
        fileId: "drive-file-id",
        version: "128",
        name: "Customer renewal playbook",
        mimeType: "application/vnd.google-apps.document",
        modifiedTime: "2026-08-10T08:30:00.000Z",
        webViewLink: "https://drive.google.com/drive-file-link",
        folderPath: ["Company", "Sales"],
        summary: "How account teams prepare and approve renewals.",
        keywords: ["renewal", "approval", "account team"],
        content: "Optional normalized source text or selected evidence.",
      }],
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(template, null, 2)], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "brian-google-drive-enrichment-v1.json";
    anchor.click();
    URL.revokeObjectURL(url);
  }

  function buildBatches(files: unknown[]): unknown[][] {
    const batches: unknown[][] = [];
    let current: unknown[] = [];
    for (const file of files) {
      const candidate = [...current, file];
      const bytes = new TextEncoder().encode(JSON.stringify({
        schemaVersion: 1,
        source: "google-drive",
        files: candidate,
      })).byteLength;
      if (candidate.length > 25 || bytes > 750_000) {
        if (current.length === 0) throw new Error(copy.errEntryTooLarge);
        batches.push(current);
        current = [file];
        const singleBytes = new TextEncoder().encode(JSON.stringify(file)).byteLength;
        if (singleBytes > 700_000) throw new Error(copy.errEntryTooLarge);
      } else {
        current = candidate;
      }
    }
    if (current.length) batches.push(current);
    return batches;
  }

  async function uploadBundle(file: File) {
    setUploading(true);
    setError(null);
    setResult(null);
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error(copy.errFileTooLarge);
      let parsed: unknown;
      try { parsed = JSON.parse(await file.text()); }
      catch { throw new Error(copy.errInvalidJson); }
      if (!parsed || typeof parsed !== "object") throw new Error(copy.errInvalidBundle);
      const bundle = parsed as { schemaVersion?: unknown; source?: unknown; files?: unknown };
      if (bundle.schemaVersion !== 1 || bundle.source !== "google-drive" || !Array.isArray(bundle.files) || bundle.files.length === 0) {
        throw new Error(copy.errInvalidBundle);
      }
      const confirmed = await confirmDialog({
        title: copy.confirmTitle,
        description: copy.confirmDesc.replace("{count}", String(bundle.files.length)),
        confirmLabel: copy.confirmBtn,
        cancelLabel: copy.cancelBtn,
      });
      if (!confirmed) return;
      const batches = buildBatches(bundle.files);
      let accepted = 0;
      let skipped = 0;
      for (const files of batches) {
        const res = await authFetch(`${API_URL}/api/connectors/gdrive/enrichment-import`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            workspaceId: props.workspaceId,
            connectorInstanceId: props.connectorInstanceId,
            bundle: { schemaVersion: 1, source: "google-drive", files },
          }),
        });
        if (res.status === 403) throw new Error(copy.errNotAdmin);
        if (!res.ok) throw new Error(copy.errInvalidBundle);
        const data = await res.json() as { accepted?: number; skipped?: number };
        accepted += data.accepted ?? 0;
        skipped += data.skipped ?? 0;
      }
      setResult({ accepted, skipped });
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.errUpload);
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return (
    <div className="mt-4 rounded-lg border border-border bg-muted/20 p-3 space-y-3">
      <div>
        <div className="text-[13px] font-medium">{copy.title}</div>
        <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{copy.desc}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={uploading}
          className="inline-flex items-center gap-1.5 rounded-md bg-action px-3 py-1.5 text-xs font-medium text-action-foreground hover:bg-action/90 disabled:opacity-50 min-h-11 sm:min-h-0"
        >
          <Upload className="h-3.5 w-3.5" />
          {uploading ? copy.uploadingBtn : copy.uploadBtn}
        </button>
        <button
          type="button"
          onClick={downloadTemplate}
          disabled={uploading}
          className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted disabled:opacity-50 min-h-11 sm:min-h-0"
        >
          <Download className="h-3.5 w-3.5" />
          {copy.templateBtn}
        </button>
        <input
          ref={inputRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void uploadBundle(file);
          }}
        />
      </div>
      <p className="text-[10px] leading-relaxed text-muted-foreground">{copy.formatHint}</p>
      {result && (
        <p className="text-[11px] text-emerald-600 dark:text-emerald-400">
          {copy.uploaded.replace("{accepted}", String(result.accepted)).replace("{skipped}", String(result.skipped))}
        </p>
      )}
      {status && status.total > 0 && (
        <p className="text-[11px] text-muted-foreground">
          {copy.status
            .replace("{done}", String(status.done))
            .replace("{pending}", String(status.pending))
            .replace("{processing}", String(status.processing))
            .replace("{failed}", String(status.failed))}
        </p>
      )}
      {error && <p className="text-[11px] text-destructive">{error}</p>}
    </div>
  );
}

// ── Chevron icon ──────────────────────────────────────────────
function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      width="14" height="14" viewBox="0 0 14 14" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
      className={`transition-transform duration-200 ${open ? "rotate-180" : ""}`}
    >
      <path d="M3 5l4 4 4-4" />
    </svg>
  );
}

// ── Custom-connector auth section (shared by add form + settings tab) ──
//
// Auth-type Select + per-type secret fields. Validation lives in the pure
// `buildCustomConnectorPayload` (lib/connector-auth-form.ts); this only
// renders inputs and the mapped inline error. Secrets render as password
// fields and are never prefilled — in edit mode a blank secret means
// "keep the current one" (the keep-secret hint communicates that).
function ConnectorAuthSection(props: {
  fieldClass: string;
  authType: ConnectorAuthType;
  onAuthType: (v: ConnectorAuthType) => void;
  oauthId: string; onOauthId: (v: string) => void;
  oauthSecret: string; onOauthSecret: (v: string) => void;
  cloudflareId: string; onCloudflareId: (v: string) => void;
  cloudflareSecret: string; onCloudflareSecret: (v: string) => void;
  bearerToken: string; onBearerToken: (v: string) => void;
  headerName: string; onHeaderName: (v: string) => void;
  headerValue: string; onHeaderValue: (v: string) => void;
  /** Edit mode — blank secrets keep the stored ones. */
  editing: boolean;
  error: ConnectorAuthFormError | "saveFailed" | null;
}) {
  const t = useT();
  const tc = t.settings.connectors;
  const secretPlaceholder = (label: string) => (props.editing ? tc.keepSecretPlaceholder : label);
  const errorText =
    props.error === "secretRequired" ? tc.authSecretRequired
    : props.error === "invalidHeaderName" ? tc.authInvalidHeaderName
    : props.error === "saveFailed" ? tc.authSaveFailed
    : null;
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <span className="text-xs text-muted-foreground shrink-0">{tc.authTypeLabel}</span>
        <Select items={[{ value: "none", label: tc.authTypeNone }, { value: "bearer", label: tc.authTypeBearer }, { value: "custom_header", label: tc.authTypeCustomHeader }, { value: "cloudflare_service_token", label: tc.authTypeCloudflareServiceToken }, { value: "oauth", label: tc.authTypeOauth }]} value={props.authType} onValueChange={(v) => { if (v) props.onAuthType(v as ConnectorAuthType); }}>
          <SelectTrigger size="sm" className="text-[16px] md:text-sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="none">{tc.authTypeNone}</SelectItem>
            <SelectItem value="bearer">{tc.authTypeBearer}</SelectItem>
            <SelectItem value="custom_header">{tc.authTypeCustomHeader}</SelectItem>
            <SelectItem value="cloudflare_service_token">{tc.authTypeCloudflareServiceToken}</SelectItem>
            <SelectItem value="oauth">{tc.authTypeOauth}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {props.authType === "oauth" && (
        <>
          <input
            type="text" placeholder={tc.oauthIdPlaceholder} value={props.oauthId}
            onChange={(e) => props.onOauthId(e.target.value)}
            className={props.fieldClass}
          />
          <input
            type="password" placeholder={secretPlaceholder(tc.oauthSecretPlaceholder)} value={props.oauthSecret}
            onChange={(e) => props.onOauthSecret(e.target.value)}
            autoComplete="new-password"
            className={props.fieldClass}
          />
        </>
      )}
      {props.authType === "cloudflare_service_token" && (
        <div className="space-y-3">
          <input
            type="password" aria-label={tc.cloudflareClientIdPlaceholder}
            placeholder={secretPlaceholder(tc.cloudflareClientIdPlaceholder)} value={props.cloudflareId}
            onChange={(e) => props.onCloudflareId(e.target.value)}
            autoComplete="new-password"
            className={props.fieldClass}
          />
          <input
            type="password" aria-label={tc.cloudflareClientSecretPlaceholder}
            placeholder={secretPlaceholder(tc.cloudflareClientSecretPlaceholder)} value={props.cloudflareSecret}
            onChange={(e) => props.onCloudflareSecret(e.target.value)}
            autoComplete="new-password"
            className={props.fieldClass}
          />
          <p className="text-xs text-muted-foreground">{props.editing ? tc.cloudflareKeepPairHint : tc.cloudflarePairRequiredHint}</p>
        </div>
      )}
      {props.authType === "bearer" && (
        <input
          type="password" placeholder={secretPlaceholder(tc.bearerTokenPlaceholder)} value={props.bearerToken}
          onChange={(e) => props.onBearerToken(e.target.value)}
          autoComplete="new-password"
          className={props.fieldClass}
        />
      )}
      {props.authType === "custom_header" && (
        <>
          <input
            type="text" placeholder={tc.headerNamePlaceholder} value={props.headerName}
            onChange={(e) => props.onHeaderName(e.target.value)}
            className={props.fieldClass}
          />
          <input
            type="password" placeholder={secretPlaceholder(tc.headerValuePlaceholder)} value={props.headerValue}
            onChange={(e) => props.onHeaderValue(e.target.value)}
            autoComplete="new-password"
            className={props.fieldClass}
          />
        </>
      )}
      {errorText && (
        <div className="text-[11px] text-destructive bg-destructive/10 border border-destructive/30 rounded-lg px-3 py-2">
          {errorText}
        </div>
      )}
    </div>
  );
}

// ── Connectors list — the signed-in account's connectors ──
//
// The single unified Studio -> Connectors list. Backed by `GET /api/connectors`
// (scope='user' rows). Every connector is personal; connecting one
// auto-exposes it to the active workspace, solo included (a `connector_grant`
// at the member's clearance, computed server-side). Each exposed row carries a
// "Workspace" badge and a control to stop sharing.
function ConnectorsList() {
  const t = useT();
  const tc = t.settings.connectors;
  const { activeId, active } = useWorkspaces();
  const workspaceId = activeId ?? "";
  const currentSetupContinuation = () =>
    typeof window === "undefined"
      ? undefined
      : parseConnectorAuthorizationContinuation(window.location.search);
  // The list paints from the surface cache (instant-navigation contract):
  // a revisit renders last-known rows on the first frame and revalidates
  // behind them; `loading` is true only when nothing is cached.
  const {
    connectors,
    loading,
    refresh: refreshConnectors,
    mutate: mutateConnectors,
    markStale: markConnectorsStale,
  } = useConnectorsList(workspaceId);
  const [connecting, setConnecting] = useState<string | null>(null);
  // Master-detail selection — a rowId (instance UUID, slug for placeholders)
  // OR a bare provider slug from the OAuth `?connected=` return when the
  // callback didn't carry `?instance=` (resolution below tries both).
  // Null = no explicit pick yet → first rail row.
  const [selected, setSelected] = useState<string | null>(null);
  // Phone single-pane (responsive contract M1 / M5): below `md` the rail and
  // the detail are two screens, not two columns. The first row is still
  // auto-selected (so `md+` opens on a connector), but the detail only takes
  // the pane once a row is TAPPED (or a connect flow reveals a form), and
  // Back returns to the rail. On `md+` both render side by side and this
  // flag is inert.
  const [detailOpen, setDetailOpen] = useState(false);
  const detailRef = useRef<HTMLDivElement | null>(null);
  // The Studio pane is its own scroll container and the rail can run 500px+,
  // so a tap near its bottom would otherwise open the detail below the fold.
  useEffect(() => {
    if (!detailOpen || !isPhoneViewport()) return;
    detailRef.current?.scrollIntoView({ block: "start" });
  }, [detailOpen, selected]);
  const [expandTab, setExpandTab] = useState<"tools" | "settings">("tools");
  const [toolsMap, setToolsMap] = useState<Record<string, { tools: ToolPermission[]; serverName: string; loading: boolean }>>({});

  // Edit form state (for custom connector settings tab)
  const [editName, setEditName] = useState("");
  const [editUrl, setEditUrl] = useState("");
  const [editAuthType, setEditAuthType] = useState<ConnectorAuthType>("none");
  const [editOauthId, setEditOauthId] = useState("");
  const [editOauthSecret, setEditOauthSecret] = useState("");
  const [editCloudflareId, setEditCloudflareId] = useState("");
  const [editCloudflareSecret, setEditCloudflareSecret] = useState("");
  const [editBearerToken, setEditBearerToken] = useState("");
  const [editHeaderName, setEditHeaderName] = useState("");
  const [editHeaderValue, setEditHeaderValue] = useState("");
  const [editAuthError, setEditAuthError] = useState<ConnectorAuthFormError | "saveFailed" | null>(null);

  // Add form
  const [showAddForm, setShowAddForm] = useState(false);
  const [newName, setNewName] = useState("");
  const [newUrl, setNewUrl] = useState("");
  const [newAuthType, setNewAuthType] = useState<ConnectorAuthType>("none");
  const [newOauthId, setNewOauthId] = useState("");
  const [newOauthSecret, setNewOauthSecret] = useState("");
  const [newCloudflareId, setNewCloudflareId] = useState("");
  const [newCloudflareSecret, setNewCloudflareSecret] = useState("");
  const [newBearerToken, setNewBearerToken] = useState("");
  const [newHeaderName, setNewHeaderName] = useState("");
  const [newHeaderValue, setNewHeaderValue] = useState("");
  const [addAuthError, setAddAuthError] = useState<ConnectorAuthFormError | "saveFailed" | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);

  // Connection probe (custom connectors) — per-connector-id result of
  // POST /custom/:id/test. `connected` on the row is flipped from the
  // probe response, so the pill reflects a real MCP handshake.
  const [probeState, setProbeState] = useState<Record<string, { status: "testing" | "ok" | "fail"; toolCount?: number; error?: string }>>({});

  const [activeAssistantId, setActiveAssistantId] = useState<string | null>(null);
  const [showBrowse, setShowBrowse] = useState(false);

  // Workspace exposure — connectorInstanceId → grantId for the active
  // workspace. Drives the "Share with workspace" control in each row.
  const [exposedGrants, setExposedGrants] = useState<Record<string, string>>({});
  // connector_instance id whose last expose/revoke failed — drives the
  // inline error shown under that row's Share control.
  const [exposeError, setExposeError] = useState<string | null>(null);
  // The connector the user JUST connected — drives the one-time auto-expose
  // to the active workspace. Carries the instance UUID whenever the connect
  // path returned one; a slug-only arm only resolves while the provider has
  // a single instance (resolveAutoExpose fails closed on ambiguity).
  const [justConnected, setJustConnected] = useState<AutoExposeArm | null>(null);

  // PAT input state (for connectors like GitHub that use API keys)
  const [patInput, setPatInput] = useState("");
  const [showPatInput, setShowPatInput] = useState<string | null>(null);

  // Bring-your-own GCS storage form state (the `gcs` connector). Unlike PAT,
  // it needs a service-account key + bucket and validates on the server.
  const [showGcsForm, setShowGcsForm] = useState<string | null>(null);
  const [gcsKey, setGcsKey] = useState("");
  const [gcsBucket, setGcsBucket] = useState("");
  const [gcsProjectId, setGcsProjectId] = useState("");
  const [gcsError, setGcsError] = useState<string | null>(null);

  // Bring-your-own S3-compatible storage form state (the `s3` connector).
  // Sibling of the GCS form: bucket + region + endpoint + access/secret keys,
  // validated on the server.
  const [showS3Form, setShowS3Form] = useState<string | null>(null);
  const [s3Bucket, setS3Bucket] = useState("");
  const [s3Region, setS3Region] = useState("");
  const [s3Endpoint, setS3Endpoint] = useState("");
  const [s3AccessKeyId, setS3AccessKeyId] = useState("");
  const [s3SecretKey, setS3SecretKey] = useState("");
  const [s3Error, setS3Error] = useState<string | null>(null);

  const [showLocalForm, setShowLocalForm] = useState<string | null>(null);
  const [localDirPath, setLocalDirPath] = useState("");
  const [localDirError, setLocalDirError] = useState<string | null>(null);
  const [localDirNotice, setLocalDirNotice] = useState<string | null>(null);

  const [showCliForm, setShowCliForm] = useState<string | null>(null);
  const [newCliLabel, setNewCliLabel] = useState("");
  const [newCliBinaryPath, setNewCliBinaryPath] = useState("");
  const [newCliArgs, setNewCliArgs] = useState("");
  const [newCliCwd, setNewCliCwd] = useState("");
  const [newCliError, setNewCliError] = useState<string | null>(null);
  const [cliLabel, setCliLabel] = useState("");
  const [cliBinaryPath, setCliBinaryPath] = useState("");
  const [cliArgs, setCliArgs] = useState("");
  const [cliCwd, setCliCwd] = useState("");
  const [cliError, setCliError] = useState<string | null>(null);
  const [cliTimeoutMs, setCliTimeoutMs] = useState("30000");
  const [cliEnvKeys, setCliEnvKeys] = useState<string[]>([]);

  // Company mailbox (imap) form state — one dialog with progressive
  // disclosure: email (MX-resolves the preset on blur) + app password, with
  // Advanced host/port fields for unrecognized servers. The server verifies
  // the credential live (IMAP login + SMTP) before storing anything.
  const [showImapForm, setShowImapForm] = useState<string | null>(null);
  const [imapEmail, setImapEmail] = useState("");
  const [imapPassword, setImapPassword] = useState("");
  const [imapDetecting, setImapDetecting] = useState(false);
  const [imapPreset, setImapPreset] = useState<{ presetId: string } | null>(null);
  const [imapResolved, setImapResolved] = useState(false);
  const [imapShowAdvanced, setImapShowAdvanced] = useState(false);
  const [imapHostIn, setImapHostIn] = useState("");
  const [imapPortIn, setImapPortIn] = useState("993");
  const [imapSmtpHostIn, setImapSmtpHostIn] = useState("");
  const [imapSmtpPortIn, setImapSmtpPortIn] = useState("465");
  const [imapShowHelp, setImapShowHelp] = useState(false);
  const [imapError, setImapError] = useState<string | null>(null);

  // Shopify connect form state. One path: the store domain (which the tools key
  // on) plus a pasted Admin API token. The domain still comes first because the
  // credential envelope is keyed on the canonical {handle}.myshopify.com host.
  // `shopifyConnectOpts` remembers the add-another / reconnect intent between
  // opening the form and acting.
  const [showShopifyForm, setShowShopifyForm] = useState<string | null>(null);
  const [shopifyDomain, setShopifyDomain] = useState("");
  const [shopifyToken, setShopifyToken] = useState("");
  const [shopifyError, setShopifyError] = useState<string | null>(null);
  const [shopifyShowHelp, setShopifyShowHelp] = useState(false);
  // BYO app credentials (the primary path): the merchant's own custom-distribution
  // app. Stored before the authorize redirect, so the instance exists first.
  // docs/architecture/integrations/shopify.md → "Per-merchant app credentials".
  const [shopifyAppId, setShopifyAppId] = useState("");
  const [shopifyAppSecret, setShopifyAppSecret] = useState("");
  const [shopifyShowPaste, setShopifyShowPaste] = useState(false);
  const [shopifyConnectOpts, setShopifyConnectOpts] = useState<{ addAnother?: boolean; instanceId?: string } | null>(null);
  // Branded-domain resolution: the canonical {handle}.myshopify.com we detected
  // for whatever the user typed (a branded domain resolves via a server probe;
  // a myshopify domain / bare handle resolves locally). See resolveEffectiveShopDomain.
  const [shopifyResolved, setShopifyResolved] = useState<string | null>(null);
  const [shopifyResolving, setShopifyResolving] = useState(false);
  const [shopifyResolveFailed, setShopifyResolveFailed] = useState(false);

  // WordPress managed-content connection. The server verifies both the
  // Application Password and the fixed OSS bridge endpoint before storage.
  const [showWordPressForm, setShowWordPressForm] = useState<string | null>(null);
  const [wordpressSiteUrl, setWordpressSiteUrl] = useState("");
  const [wordpressUsername, setWordpressUsername] = useState("");
  const [wordpressApplicationPassword, setWordpressApplicationPassword] = useState("");
  const [wordpressError, setWordpressError] = useState<string | null>(null);
  const [wordpressShowHelp, setWordpressShowHelp] = useState(false);
  const [wordpressConnectOpts, setWordpressConnectOpts] = useState<ConnectorConnectOptions | null>(null);

  // Google Search Console (gsc) - a pasted service-account key. The server
  // verifies the key against Search Console (token + property list) before
  // storing it; the default property is packed into the credential envelope.
  const [showGscForm, setShowGscForm] = useState<string | null>(null);
  const [gscKeyJson, setGscKeyJson] = useState("");
  const [gscDefaultSite, setGscDefaultSite] = useState("");
  const [gscError, setGscError] = useState<string | null>(null);
  const [gscShowHelp, setGscShowHelp] = useState(false);
  const [gscConnectOpts, setGscConnectOpts] = useState<ConnectorConnectOptions | null>(null);

  // Microsoft Teams (msgraph) — the workspace's own Entra app registration.
  // Same two-hop shape as Shopify BYO: store the app pair server-side FIRST,
  // then redirect to consent against it. The secret is write-only by design;
  // the panel shows the client id it holds and re-collects the secret to
  // change it. See docs/architecture/integrations/msgraph.md -> "Auth".
  const [showMsGraphForm, setShowMsGraphForm] = useState<string | null>(null);
  const [msgraphAppId, setMsGraphAppId] = useState("");
  const [msgraphAppSecret, setMsGraphAppSecret] = useState("");
  const [msgraphTenantId, setMsGraphTenantId] = useState("");
  const [msgraphError, setMsGraphError] = useState<string | null>(null);
  const [msgraphShowHelp, setMsGraphShowHelp] = useState(false);
  const [msgraphConnectOpts, setMsGraphConnectOpts] = useState<ConnectorConnectOptions | null>(null);
  const [guestConsent, setGuestConsent] = useState<{ rid: string; consent: MsGraphConsent } | null>(null);
  const [guestTenant, setGuestTenant] = useState("");
  const [msgraphStatus, setMsGraphStatus] = useState<MsGraphAppStatus | null>(null);

  // Google Drive has two explicit connect paths. Managed uses Brian's
  // drive.file app + Picker; BYO stores a workspace admin's Internal Google
  // OAuth app before requesting full-Drive read consent.
  const [showGDriveConnect, setShowGDriveConnect] = useState<string | null>(null);
  const [gdriveConnectStep, setGdriveConnectStep] = useState<"choice" | "byo">("choice");
  const [gdriveAppId, setGdriveAppId] = useState("");
  const [gdriveAppSecret, setGdriveAppSecret] = useState("");
  const [gdriveProjectNumber, setGdriveProjectNumber] = useState("");
  const [gdrivePickerApiKey, setGdrivePickerApiKey] = useState("");
  const [gdriveConnectError, setGdriveConnectError] = useState<string | null>(null);
  const [gdriveConnectOpts, setGdriveConnectOpts] = useState<{ addAnother?: boolean; instanceId?: string } | null>(null);

  // "Add another account" state — provider slug whose add-another form is open,
  // plus the nickname + secret for the new instance.
  const [addAnotherFor, setAddAnotherFor] = useState<string | null>(null);
  const [addLabel, setAddLabel] = useState("");
  const [addPat, setAddPat] = useState("");
  // Inline rename — connector_instance UUID being renamed + its draft label.
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameLabel, setRenameLabel] = useState("");

  // Connector config state (e.g. gcal sendUpdates)
  const [configMap, setConfigMap] = useState<Record<string, Record<string, unknown>>>({});

  // ── Workspace-owned connector management ──────────────────────
  // [COMP:web/workspace-connector-manage] — full management surface for
  // scope='workspace' (source==='team_native') connectors: sensitivity (fetched
  // separately, the connectors list omits it), the shared per-tool policy, and
  // the inline Edit / Reconnect forms. Any team_native row the list surfaces is
  // already within the member's clearance (listUsableWorkspaceConnectors applies
  // the same gate as the route's requireConnectorClearance), so presence ==
  // "cleared to manage" and no extra clearance signal is needed here.
  // instanceId -> current sensitivity, for the Edit form.
  const [wsOwnedSensitivity, setWsOwnedSensitivity] = useState<Record<string, SensitivityTier>>({});
  // instanceId -> shared per-tool policy plus the live custom-MCP catalog.
  const [wsToolPolicies, setWsToolPolicies] = useState<Record<string, {
    policies: Record<string, ToolPolicy>;
    tools: WorkspaceToolCatalogItem[];
    loading: boolean;
    error: boolean;
  }>>({});
  // The workspace-owned instance whose Edit / Reconnect form is open.
  const [wsEditingId, setWsEditingId] = useState<string | null>(null);
  const [wsEditLabel, setWsEditLabel] = useState("");
  const [wsEditSensitivity, setWsEditSensitivity] = useState<SensitivityTier>("internal");
  const [wsReconnectId, setWsReconnectId] = useState<string | null>(null);
  // The workspace-owned instance whose Settings body is open (the owner panel
  // uses its Settings TAB for the same body; this panel has no tab strip).
  const [wsSettingsId, setWsSettingsId] = useState<string | null>(null);
  const [wsReconnectSecret, setWsReconnectSecret] = useState("");
  // Inline error under the workspace-owned management panel.
  const [wsManageError, setWsManageError] = useState<string | null>(null);
  // Transfer (personal -> workspace) — the instance being transferred / its error.
  const [transferringId, setTransferringId] = useState<string | null>(null);
  const [transferError, setTransferError] = useState<string | null>(null);

  // Drive-picker error (e.g. not-configured / token failure). Rendered as a
  // transient banner in any panel that wraps a DrivePicker trigger.
  const [gdriveError, setGdriveError] = useState<string | null>(null);
  useEffect(() => {
    if (!gdriveError) return;
    const tm = setTimeout(() => setGdriveError(null), 6000);
    return () => clearTimeout(tm);
  }, [gdriveError]);

  // ── Fetch ────────────────────────────────────────────────────
  //
  // The list itself is read through `useConnectorsList` (the surface cache:
  // `connectorsCacheKey(workspaceId)` + `fetchConnectorsList`), which loads
  // on mount when nothing is cached and paints the cached rows otherwise.
  // `fetchConnectors` is the post-mutation re-sync every handler below calls:
  // a forced revalidation of that same key (the rows on screen stay up while
  // it runs), plus the active-assistant read the link at the bottom needs.
  const fetchConnectors = useCallback(() => {
    const done = refreshConnectors();

    // Read active assistant from localStorage (same key as app-sidebar)
    try {
      const saved = localStorage.getItem("active-assistant-id");
      if (saved) setActiveAssistantId(saved);
    } catch {}
    // Fallback: fetch first assistant if localStorage is empty
    if (!localStorage.getItem("active-assistant-id")) {
      authFetch(`${API_URL}/api/assistants`)
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { assistants?: Array<{ id: string }> } | null) => {
          if (data?.assistants?.[0]) setActiveAssistantId(data.assistants[0].id);
        })
        .catch(() => {});
    }
    return done;
  }, [refreshConnectors]);

  // The active-assistant read runs once per workspace; the list load is the
  // cache hook's job, so this no longer refetches on mount.
  useEffect(() => {
    try {
      const saved = localStorage.getItem("active-assistant-id");
      if (saved) {
        setActiveAssistantId(saved);
        return;
      }
    } catch {}
    authFetch(`${API_URL}/api/assistants`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { assistants?: Array<{ id: string }> } | null) => {
        if (data?.assistants?.[0]) setActiveAssistantId(data.assistants[0].id);
      })
      .catch(() => {});
  }, [workspaceId]);

  useEffect(() => {
    // Reset stuck "Connecting..." state when page regains visibility
    // (e.g. user navigated back from OAuth without completing it). The rows
    // stay on screen: mark the cached list stale and revalidate behind it
    // (an OAuth round trip may have changed a row elsewhere).
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        setConnecting(null);
        markConnectorsStale();
        void refreshConnectors();
      }
    };
    // Handle bfcache restoration (browser back button from OAuth page)
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) {
        setConnecting(null);
        markConnectorsStale();
        void refreshConnectors();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [markConnectorsStale, refreshConnectors]);

  // Load this account's connector-exposure grants and index the ones
  // pointing at the active workspace, so each row knows if it's shared.
  const fetchGrants = useCallback(() => {
    if (!active) {
      setExposedGrants({});
      return;
    }
    const wsId = active.id;
    authFetch(`${API_URL}/api/connector-instances/me/grants`)
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (data: {
          grants?: Array<{ id: string; connectorInstanceId: string; targetId: string }>;
        } | null) => {
          const map: Record<string, string> = {};
          for (const g of data?.grants ?? []) {
            if (g.targetId === wsId) map[g.connectorInstanceId] = g.id;
          }
          setExposedGrants(map);
        },
      )
      .catch(() => {});
  }, [active]);

  useEffect(() => {
    fetchGrants();
  }, [fetchGrants]);

  // Workspace-owned connectors: the connectors list omits `sensitivity`, so
  // fetch the workspace instance list (`teamNative`) and index sensitivity by
  // instance id to prefill the Edit form. Any member may read it (the route is
  // role-gated, not admin-gated).
  const fetchWorkspaceOwnedMeta = useCallback(() => {
    if (!workspaceId) return;
    authFetch(`${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/connectors`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { teamNative?: Array<{ id: string; sensitivity?: SensitivityTier }> } | null) => {
        if (!data?.teamNative) return;
        const map: Record<string, SensitivityTier> = {};
        for (const inst of data.teamNative) if (inst.sensitivity) map[inst.id] = inst.sensitivity;
        setWsOwnedSensitivity(map);
      })
      .catch(() => {});
  }, [workspaceId]);

  useEffect(() => {
    fetchWorkspaceOwnedMeta();
  }, [fetchWorkspaceOwnedMeta]);

  // The shared per-tool allow/ask/block for a workspace-owned connector, from
  // GET .../connectors/:instanceId/tool-policies. Absent tools default to 'ask'
  // when rendered against the tool catalog.
  const loadWsToolPolicies = useCallback(async (instanceId: string) => {
    if (!workspaceId) return;
    setWsToolPolicies((prev) => ({
      ...prev,
      [instanceId]: {
        policies: prev[instanceId]?.policies ?? {},
        tools: prev[instanceId]?.tools ?? [],
        loading: true,
        error: false,
      },
    }));
    try {
      const res = await authFetch(
        `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/connectors/${instanceId}/tool-policies`,
      );
      if (!res.ok) throw new Error("Failed to load workspace connector tools");
      const map: Record<string, ToolPolicy> = {};
      const data = (await res.json()) as {
        policies?: Array<{ toolName: string; policy: ToolPolicy }>;
        tools?: WorkspaceToolCatalogItem[];
      };
      for (const p of data.policies ?? []) map[p.toolName] = p.policy;
      setWsToolPolicies((prev) => ({
        ...prev,
        [instanceId]: { policies: map, tools: data.tools ?? [], loading: false, error: false },
      }));
    } catch {
      setWsToolPolicies((prev) => ({
        ...prev,
        [instanceId]: {
          policies: prev[instanceId]?.policies ?? {},
          tools: prev[instanceId]?.tools ?? [],
          loading: false,
          error: true,
        },
      }));
    }
  }, [workspaceId]);

  // ── Auto-trigger from `?connect=<id>` ───────────────────────────
  //
  // The Telegram `/connect <id>` flow hands users here. When the connectors
  // list has loaded, check for the query param and auto-fire `handleConnect(id)`
  // once — but only if the connector is known and not already connected, to
  // avoid loop-on-refresh. After firing we strip the param from the URL so a
  // subsequent reload doesn't re-trigger.
  const [autoTriggered, setAutoTriggered] = useState(false);
  useEffect(() => {
    if (loading || autoTriggered || connectors.length === 0) return;
    const sp = new URLSearchParams(window.location.search);
    const target = sp.get("connect");
    if (!target) return;
    const c = connectors.find((x) => x.id === target);
    if (!c) {
      setAutoTriggered(true);
      return;
    }
    // Select so the user sees the status; connect if not already connected.
    // Built-in primitives are always-on — selection is the whole flow.
    setSelected(rowId(c));
    setDetailOpen(true);
    if (!c.connected && !isBuiltinPrimitive(c)) handleConnect(c);
    setAutoTriggered(true);
    const url = new URL(window.location.href);
    url.searchParams.delete("connect");
    window.history.replaceState({}, "", url.toString());
    // handleConnect identity is stable enough for this one-shot effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, connectors, autoTriggered]);

  // ── Arm the post-connect nudge from `?connected=<slug>` ─────────
  //
  // The OAuth callbacks (google-connector / notion / fathom) redirect back to
  // `?connected=<slug>&instance=<uuid>` on success (the UUID is whatever
  // store-credentials minted or reconnected — absent only on the legacy
  // single-account path). Read it once on mount, arm the auto-expose for that
  // instance, expand its row, and strip the params so a refresh / bfcache
  // restore can't re-fire it.
  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    const archiveId = sp.get("teamsArchive");
    if (archiveId) {
      setSelected(archiveId);
      setDetailOpen(true);
      const url = new URL(window.location.href);
      url.searchParams.delete("teamsArchive");
      window.history.replaceState({}, "", url.toString());
      return;
    }
    const connectedSlug = sp.get("connected");
    if (!connectedSlug) return;
    const instanceId = sp.get("instance") ?? undefined;
    setJustConnected({ slug: connectedSlug, instanceId });
    setSelected(instanceId ?? connectedSlug);
    setDetailOpen(true);
    const url = new URL(window.location.href);
    url.searchParams.delete("connected");
    url.searchParams.delete("instance");
    window.history.replaceState({}, "", url.toString());
  }, []);

  // ── Auto-expose a just-connected connector to the active workspace ──
  useEffect(() => {
    if (!justConnected) return;
    const decision = resolveAutoExpose({
      connectors,
      arm: justConnected,
      workspace: active,
      exposedGrants,
    });
    if (decision.expose) {
      setJustConnected(null);
      void handleExpose(decision.connectorInstanceId);
    } else if (!decision.pending) {
      // Terminal no (no workspace / ambiguous slug / already exposed) —
      // clear so the effect doesn't spin. Pending waits for the refetch.
      setJustConnected(null);
    }
    // handleExpose is stable for this one-shot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [justConnected, connectors, active, exposedGrants]);

  const loadTools = useCallback(async (connectorId: string, instanceId?: string) => {
    const key = instanceId ?? connectorId;
    setToolsMap((prev) => ({ ...prev, [key]: { tools: [], serverName: "", loading: true } }));
    try {
      const res = await authFetch(`${API_URL}/api/connectors/${instanceId ?? connectorId}/tools`);
      if (res.ok) {
        const data = await res.json();
        setToolsMap((prev) => ({ ...prev, [key]: { tools: data.tools ?? [], serverName: data.serverName ?? "", loading: false } }));
      } else {
        setToolsMap((prev) => ({ ...prev, [key]: { ...prev[key], loading: false } }));
      }
    } catch {
      setToolsMap((prev) => ({ ...prev, [key]: { ...prev[key], loading: false } }));
    }
  }, []);

  const loadConfig = useCallback(async (target: ConfigTarget) => {
    try {
      const res = await authFetch(`${API_URL}/api/connectors/${target.path}/config`);
      if (res.ok) {
        const data = await res.json();
        setConfigMap((prev) => ({ ...prev, [target.key]: data.config ?? {} }));
      }
    } catch {}
  }, []);

  const loadCliConfig = useCallback(async (instanceId: string) => {
    try {
      const res = await authFetch(`${API_URL}/api/connectors/cli/${instanceId}`);
      if (!res.ok) return;
      const data = await res.json() as { connector?: { label?: string; binaryPath?: string; args?: string[]; cwd?: string; timeoutMs?: number; envKeys?: string[] } };
      const config = data.connector;
      if (!config) return;
      setCliLabel(config.label ?? "");
      setCliBinaryPath(config.binaryPath ?? "");
      setCliArgs((config.args ?? []).join(" "));
      setCliCwd(config.cwd ?? "");
      setCliTimeoutMs(String(config.timeoutMs ?? 30000));
      setCliEnvKeys(config.envKeys ?? []);
    } catch {}
  }, []);

  async function saveConfig(target: ConfigTarget, config: Record<string, unknown>) {
    try {
      const res = await authFetch(`${API_URL}/api/connectors/${target.path}/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config),
      });
      if (res.ok) {
        const data = await res.json();
        setConfigMap((prev) => ({ ...prev, [target.key]: data.config ?? {} }));
      }
    } catch {}
  }

  // ── Actions ──────────────────────────────────────────────────
  // Desktop shell: hand an OAuth connect to the shell's RFC 8252 loopback flow
  // (it owns CSRF + the return into the app window), because the web flow's
  // browser-cookie CSRF can't survive the Electron→system-browser jar split.
  // Returns true when handled; web (no bridge) or a non-wired provider returns
  // false, so the caller does the normal full-page redirect. `params` must NOT
  // carry `state` — the shell appends its own. Spec:
  // docs/plans/desktop-connector-oauth-return.md.
  function startConnectorOAuthOnDesktop(args: {
    connector: string;
    authorizeBase: string;
    params: URLSearchParams;
    redirectUri: string;
    opts?: { addAnother?: boolean; instanceId?: string };
  }): boolean {
    const bridge = desktopBridge();
    if (!bridge?.connectConnector || !DESKTOP_OAUTH_CONNECTORS.has(args.connector)) return false;
    bridge.connectConnector({
      connector: args.connector,
      authorizeUrl: `${args.authorizeBase}?${args.params.toString()}`,
      redirectUri: args.redirectUri,
      workspaceId,
      createNew: !!args.opts?.addAnother,
      instanceId: args.opts?.instanceId,
    });
    return true;
  }

  function startGoogleAuthorize(input: {
    connector: string;
    stateConnector?: string;
    clientId: string;
    scopes: string[];
    opts?: { addAnother?: boolean; instanceId?: string } | null;
    desktop?: boolean;
  }) {
    const redirectUri = `${window.location.origin}/api/auth/callback/google-connector`;
    const sp = new URLSearchParams({
      client_id: input.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: input.scopes.join(" "),
      access_type: "offline",
      prompt: "consent",
    });
    if (
      input.desktop &&
      startConnectorOAuthOnDesktop({
        connector: input.connector,
        authorizeBase: "https://accounts.google.com/o/oauth2/v2/auth",
        params: sp,
        redirectUri,
        opts: input.opts ?? undefined,
      })
    ) return;
    const nonce = armConnectorOauthState();
    sp.set("state", buildConnectorState({
      connector: input.stateConnector ?? input.connector,
      workspaceId,
      createNew: !!input.opts?.addAnother,
      instanceId: input.opts?.instanceId,
      nonce,
      continuation: currentSetupContinuation(),
    }));
    window.location.href = `https://accounts.google.com/o/oauth2/v2/auth?${sp}`;
  }

  /**
   * Put an inline connect form on screen.
   *
   * `handleConnect` answers some connectors with a form rendered inside the
   * selected row's detail panel instead of a redirect. Selecting here (a
   * directory-only row surfaces through `selectedHiddenAvailable`) and closing
   * the modal makes the form reachable from every entry point.
   */
  function revealConnectForm(rid: string) {
    setSelected(rid);
    setDetailOpen(true);
    setShowBrowse(false);
  }

  // `opts.addAnother` connects a new account for a provider that already has
  // one. OAuth state carries an `:add` suffix so the callback creates a fresh
  // instance instead of overwriting the first.
  async function handleConnect(c: Connector, opts?: ConnectorConnectOptions) {
    const id = c.id;
    const rid = rowId(c);
    setConnecting(rid);

    // PAT connectors — show inline token input instead of connecting immediately
    if (isPatConnector(id)) {
      setShowPatInput(rid);
      revealConnectForm(rid);
      setConnecting(null);
      return;
    }

    // GCS bring-your-own storage — show the SA-key + bucket form (validated
    // server-side) instead of the generic mark-connected POST.
    if (id === "gcs") {
      setShowGcsForm(rid);
      revealConnectForm(rid);
      setGcsError(null);
      setConnecting(null);
      return;
    }

    // S3-compatible bring-your-own storage — show the access-key + bucket form
    // (validated server-side) instead of the generic mark-connected POST.
    if (id === "s3") {
      setShowS3Form(rid);
      revealConnectForm(rid);
      setS3Error(null);
      setConnecting(null);
      return;
    }

    if (id === "local") {
      setShowLocalForm(rid);
      revealConnectForm(rid);
      setLocalDirError(null);
      setConnecting(null);
      return;
    }

    if (id === "cli") {
      setShowCliForm(rid);
      revealConnectForm(rid);
      setNewCliLabel(opts?.addAnother ? "" : (c.label ?? ""));
      setNewCliBinaryPath("");
      setNewCliArgs("");
      setNewCliCwd("");
      setNewCliError(null);
      setConnecting(null);
      return;
    }

    // Company mailbox — email + app password with MX-detected hosts,
    // verified live (IMAP login + SMTP) server-side before storing.
    if (id === "imap") {
      setShowImapForm(rid);
      setImapError(null);
      setConnecting(null);
      return;
    }

    // Google Drive is the one Google connector whose connect button first
    // chooses a capability level: Brian-managed Picker or customer-owned
    // restricted full-Drive read.
    if (id === "gdrive") {
      setShowGDriveConnect(rid);
      setGdriveConnectStep("choice");
      setGdriveConnectOpts(opts ?? null);
      setGdriveConnectError(null);
      setConnecting(null);
      return;
    }

    // Notion OAuth — separate flow (different auth URL, no scopes). The
    // workspaceId is threaded through `state` so the server callback can
    // redirect back to this workspace-scoped route. `armConnectorOauthState`
    // mints a CSRF nonce into `state` + a companion cookie the callback checks.
    if (id === "notion") {
      const redirectUri = `${window.location.origin}/api/auth/callback/notion`;
      const sp = new URLSearchParams({
        client_id: NOTION_CLIENT_ID,
        redirect_uri: redirectUri,
        response_type: "code",
        owner: "user",
      });
      if (startConnectorOAuthOnDesktop({ connector: "notion", authorizeBase: "https://api.notion.com/v1/oauth/authorize", params: sp, redirectUri, opts })) return;
      const nonce = armConnectorOauthState();
      sp.set("state", buildConnectorState({ connector: "notion", workspaceId, createNew: !!opts?.addAnother, instanceId: opts?.instanceId, nonce, continuation: currentSetupContinuation() }));
      window.location.href = `https://api.notion.com/v1/oauth/authorize?${sp}`;
      return;
    }

    // Fathom OAuth — single coarse `public_api` scope, refresh-token rotation.
    if (id === "fathom") {
      const nonce = armConnectorOauthState();
      const redirectUri = `${window.location.origin}/api/auth/callback/fathom`;
      const sp = new URLSearchParams({
        client_id: FATHOM_CLIENT_ID,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "public_api",
        state: buildConnectorState({ connector: "fathom", workspaceId, createNew: !!opts?.addAnother, instanceId: opts?.instanceId, nonce, continuation: currentSetupContinuation() }),
      });
      window.location.href = `${FATHOM_AUTHORIZE_URL}?${sp}`;
      return;
    }

    // Microsoft Graph (Teams) OAuth - delegated authorization-code grant with
    // `offline_access` against the Use Brian-owned Entra app. MUST stay ahead
    // of the generic scopes branch below, for the same reason Shopify does:
    // OFFICIAL_OAUTH_SCOPES carries an `msgraph` entry, so falling through
    // would send the user to the GOOGLE authorize URL with a Google client id.
    if (id === "msgraph") {
      // Which Entra app to consent against is a SERVER question: the workspace
      // may have registered its own (the hosted answer, since a customer admin
      // cannot reach the environment), or the deployment may configure one.
      // Asking first is also what makes the empty case actionable - an
      // authorize URL with no client_id navigates away and dead-ends on
      // Entra's own AADSTS900144 page, which names Microsoft rather than the
      // thing the user can actually fix.
      setConnecting(rid);
      opts = {
        ...opts,
        chatOnly: opts?.chatOnly ?? c.msGraphChatOnly,
        instanceId: opts?.instanceId ?? (opts?.addAnother || c.readonly ? undefined : c.connectorInstanceId),
      };
      const status = await fetchMsGraphAppStatus();
      setConnecting(null);
      if (shouldCollectWorkspaceMsGraphApp(status, opts?.preferWorkspaceApp === true)) {
        // No workspace-owned app for this catalog flow: open the form instead
        // of silently consenting against deployment config the customer cannot
        // inspect or change. Ordinary detail-panel Connect can still use that
        // fallback on a self-host.
        setGuestConsent(null);
        setMsGraphConnectOpts(opts ?? null);
        setMsGraphError(null);
        setShowMsGraphForm(rid);
        revealConnectForm(rid);
        return;
      }
      // `shouldCollectWorkspaceMsGraphApp` already rejects this shape; keep the
      // explicit guard so TypeScript does not have to infer narrowing through a
      // helper call.
      if (!status?.clientId) return;
      beginMsGraphConsent(rid, { clientId: status.clientId, tenant: status.tenantId, opts });
      return;
    }

    // Shopify — open the connect form (store domain + pasted Admin API token).
    // This branch looks like leftover OAuth plumbing and is NOT: it MUST stay
    // ahead of the generic scopes branch below, because OFFICIAL_OAUTH_SCOPES
    // still carries a `shopify` entry (it doubles as the scope checklist a
    // merchant's own custom app has to grant). Delete this early return and a
    // Shopify connect falls through to the GOOGLE authorize URL.
    if (id === "shopify") {
      setJustConnected(null); // A pending reviewed setup must never inherit an auto-exposure arm.
      setShowShopifyForm(rid);
      revealConnectForm(rid);
      setShopifyConnectOpts(opts ?? null);
      setShopifyError(null);
      setConnecting(null);
      return;
    }

    if (id === "wordpress") {
      setShowWordPressForm(rid);
      revealConnectForm(rid);
      setWordpressConnectOpts(opts ?? null);
      setWordpressError(null);
      setConnecting(null);
      return;
    }

    if (id === "gsc") {
      setShowGscForm(rid);
      revealConnectForm(rid);
      setGscConnectOpts(opts ?? null);
      setGscError(null);
      setConnecting(null);
      return;
    }

    // Google OAuth connectors — build Google OAuth URL client-side. The
    // connector id + workspaceId ride in `state` (`gcal[:add]:<workspaceId>`,
    // the same `:add` intent Notion/Fathom carry — the callback creates a
    // fresh instance instead of overwriting the first).
    const scopes = OAUTH_SCOPES_WITH_EMAIL[id];
    if (scopes) {
      startGoogleAuthorize({
        connector: id,
        clientId: GOOGLE_CLIENT_ID,
        scopes,
        opts,
        desktop: true,
      });
      return;
    }

    // Non-OAuth connectors — call backend directly. A specific instance
    // (custom / directory) reconnects by UUID; a placeholder connects by slug.
    try {
      const connectUrl = c.connectorInstanceId
        ? `${API_URL}/api/connectors/instances/${c.connectorInstanceId}/connect`
        : `${API_URL}/api/connectors/${id}/connect`;
      const res = await authFetch(connectUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      if (res.ok) {
        mutateConnectors((prev) => prev.map((x) => (isSameRow(x, c) ? { ...x, connected: true } : x)));
        setSelected(rid);
        loadTools(id);
        // Refetch so the new connector_instance UUID lands in state, then arm
        // the auto-expose (with the UUID when the row already carries one).
        fetchConnectors();
        setJustConnected({ slug: id, instanceId: c.connectorInstanceId });
      }
    } catch {
      // silently fail
    }
    setConnecting(null);
  }

  // Connect ANOTHER account for a provider that already has one.
  async function handleAddAnother(c: Connector) {
    const flow = resolveConnectorAddAnotherFlow(c);
    if (flow === "cli-form") {
      await handleConnect(c, { addAnother: true });
      return;
    }
    if (flow === "pat-form") {
      // GitHub PAT → inline label + token form (createNew).
      setAddAnotherFor(c.id);
      setAddLabel("");
      setAddPat("");
      setSelected(rowId(c));
      return;
    }
    if (flow === "imap-form") {
      // Company Email uses its existing inline credentials form. The connect
      // route keys on address: a new address adds an instance, while the same
      // address intentionally reconnects that mailbox.
      await handleConnect(c, { addAnother: true });
      return;
    }
    if (flow === "wordpress-form") {
      await handleConnect(c, { addAnother: true });
      return;
    }
    if (flow === "gsc-form") {
      await handleConnect(c, { addAnother: true });
      return;
    }
    if (flow === "oauth") {
      // Notion / Fathom → OAuth with the `:add` intent.
      await handleConnect(c, { addAnother: true });
      return;
    }
    // Directory remote MCP → create a fresh instance, then refresh.
    try {
      await authFetch(`${API_URL}/api/connectors/directory/${c.id}/add`, { method: "POST" });
      fetchConnectors();
    } catch {
      // silently fail
    }
  }

  // Save a brand-new GitHub PAT instance ("Add another").
  async function handleSaveAddAnother(provider: string) {
    if (!addPat.trim()) return;
    setConnecting(`add:${provider}`);
    try {
      const res = await authFetch(`${API_URL}/api/connectors/${provider}/store-credentials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pat: addPat.trim(), createNew: true, label: addLabel.trim() || undefined }),
      });
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { connectorInstanceId?: string };
        setAddAnotherFor(null);
        setAddPat("");
        setAddLabel("");
        fetchConnectors();
        // Connect-in-context: the NEW instance auto-exposes to the active
        // workspace, same as a first connect. The createNew response always
        // names the minted instance, so the arm can never hit the ambiguous
        // multi-instance case.
        if (data.connectorInstanceId) {
          setSelected(data.connectorInstanceId);
          setJustConnected({ slug: provider, instanceId: data.connectorInstanceId });
        }
      }
    } catch {
      // silently fail
    }
    setConnecting(null);
  }

  // Rename a connector instance (nickname).
  async function handleRename(c: Connector) {
    const iid = c.connectorInstanceId;
    if (!iid || !renameLabel.trim()) return;
    try {
      const res = await authFetch(`${API_URL}/api/connectors/instances/${iid}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: renameLabel.trim() }),
      });
      if (res.ok) {
        mutateConnectors((prev) => prev.map((x) => (isSameRow(x, c) ? { ...x, label: renameLabel.trim() } : x)));
        setRenamingId(null);
      }
    } catch {
      // silently fail
    }
  }

  // Saves the PAT for the primary / placeholder GitHub row. "Add another"
  // uses `handleSaveAddAnother` (createNew + nickname) instead.
  async function handleSavePat(c: Connector) {
    if (!patInput.trim()) return;
    const rid = rowId(c);
    setConnecting(rid);
    try {
      const body: Record<string, unknown> = { pat: patInput.trim() };
      if (c.connectorInstanceId) body.instanceId = c.connectorInstanceId;
      const res = await authFetch(`${API_URL}/api/connectors/${c.id}/store-credentials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        // The multi-instance paths name the instance they minted/reconnected;
        // arming with it keeps the auto-expose off any OTHER instance of the
        // same provider. The legacy path returns none — slug-only arm, which
        // resolveAutoExpose only honors while the provider has one instance.
        const data = (await res.json().catch(() => ({}))) as { connectorInstanceId?: string };
        mutateConnectors((prev) => prev.map((x) => (isSameRow(x, c) ? { ...x, connected: true } : x)));
        setSelected(rid);
        loadTools(c.id);
        // Refetch so the new connector_instance UUID lands in state, then arm
        // the auto-expose.
        fetchConnectors();
        setJustConnected({
          slug: c.id,
          instanceId: data.connectorInstanceId ?? c.connectorInstanceId,
        });
      }
    } catch {}
    setPatInput("");
    setShowPatInput(null);
    setConnecting(null);
  }

  // Resolve whatever the merchant typed to the canonical {handle}.myshopify.com.
  // A myshopify domain / bare handle / admin URL resolves locally; a BRANDED
  // domain (shop.theirbrand.com) is resolved server-side via the /admin probe,
  // because that's the one host they never see. Returns null when it can't be
  // mapped, so the caller shows the manual .myshopify.com fallback.
  async function resolveEffectiveShopDomain(): Promise<string | null> {
    const direct = normalizeShopifyShopDomain(shopifyDomain);
    if (direct) return direct;
    if (shopifyResolved) return shopifyResolved;
    const raw = shopifyDomain.trim();
    if (!raw || !raw.includes(".")) return null;
    try {
      const res = await authFetch(`${API_URL}/api/connectors/shopify/resolve-domain`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: raw }),
      });
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { shopDomain?: string };
        if (data.shopDomain) {
          setShopifyResolved(data.shopDomain);
          return data.shopDomain;
        }
      }
    } catch {}
    return null;
  }

  function handleShopifyDomainChange(value: string) {
    setShopifyDomain(value);
    setShopifyError(null);
    setShopifyResolveFailed(false);
    // Direct shapes resolve instantly; branded domains normalize to null and
    // get probed on blur.
    setShopifyResolved(normalizeShopifyShopDomain(value));
  }

  async function handleShopifyDomainBlur() {
    if (shopifyResolving || shopifyResolved) return;
    const raw = shopifyDomain.trim();
    // Already resolvable locally, empty, or not a domain yet → nothing to probe.
    if (!raw || normalizeShopifyShopDomain(raw) || !raw.includes(".")) return;
    setShopifyResolving(true);
    setShopifyResolveFailed(false);
    const resolved = await resolveEffectiveShopDomain();
    if (!resolved) setShopifyResolveFailed(true);
    setShopifyResolving(false);
  }

  // Shopify BYO connect — the PRIMARY path. Two hops: store the merchant's own
  // app credentials (so the instance exists and the API holds the secret), then
  // redirect to THEIR app's authorize URL. The code exchange happens in the API,
  // never here — app-web must not receive a client secret.
  // docs/architecture/integrations/shopify.md → "Per-merchant app credentials".
  // ── Microsoft Teams (msgraph) — workspace-owned Entra app ──────
  //
  // Two hops, the Shopify BYO shape: PUT the app pair (server-side, encrypted,
  // owner/admin only), then redirect to consent against it. The code exchange
  // runs in the API, never here - app-web must not hold a customer's client
  // secret. docs/architecture/integrations/msgraph.md -> "Auth".

  function startManagedGDriveConnect() {
    if (!GOOGLE_CLIENT_ID) {
      setGdriveConnectError(tc.gdriveConnect.errManagedUnavailable);
      return;
    }
    startGoogleAuthorize({
      connector: "gdrive",
      clientId: GOOGLE_CLIENT_ID,
      scopes: OAUTH_SCOPES_WITH_EMAIL.gdrive ?? [],
      opts: gdriveConnectOpts,
      desktop: true,
    });
  }

  async function saveGDriveByoApp(c: Connector) {
    const clientId = gdriveAppId.trim();
    const clientSecret = gdriveAppSecret.trim();
    const projectNumber = gdriveProjectNumber.trim();
    const pickerApiKey = gdrivePickerApiKey.trim();
    if (!clientId || !clientSecret || !projectNumber || !pickerApiKey) return;
    const rid = rowId(c);
    setConnecting(rid);
    setGdriveConnectError(null);
    try {
      const res = await authFetch(`${API_URL}/api/connectors/gdrive/app-credentials`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId, clientId, clientSecret, projectNumber, pickerApiKey }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setGdriveConnectError(
          body.error === "not_admin" || body.error === "not_member"
            ? tc.gdriveConnect.errNotAdmin
            : tc.gdriveConnect.errSave,
        );
        setConnecting(null);
        return;
      }
      const saved = (await res.json()) as { clientId?: string };
      startGoogleAuthorize({
        connector: "gdrive",
        stateConnector: "gdrive-byo",
        clientId: saved.clientId ?? clientId,
        scopes: [...GDRIVE_BYO_OAUTH_SCOPES],
        opts: gdriveConnectOpts,
      });
    } catch {
      setGdriveConnectError(tc.gdriveConnect.errSave);
      setConnecting(null);
    }
  }

  function closeGDriveConnect() {
    setShowGDriveConnect(null);
    setGdriveConnectStep("choice");
    setGdriveAppId("");
    setGdriveAppSecret("");
    setGdriveProjectNumber("");
    setGdrivePickerApiKey("");
    setGdriveConnectError(null);
    setGdriveConnectOpts(null);
  }

  async function fetchMsGraphAppStatus(): Promise<MsGraphAppStatus | null> {
    try {
      const res = await authFetch(
        `${API_URL}/api/connectors/msgraph/app-credentials?workspaceId=${encodeURIComponent(workspaceId)}`,
      );
      if (!res.ok) return null;
      const status = (await res.json()) as MsGraphAppStatus;
      setMsGraphStatus(status);
      return status;
    } catch {
      return null;
    }
  }

  /** Open the workspace app editor without starting OAuth. The public fields
   *  are safe to prefill; the client secret remains write-only and must be
   *  pasted again when replacing the registration. */
  async function openMsGraphAppEditor(c: Connector) {
    const rid = rowId(c);
    setConnecting(rid);
    setMsGraphError(null);
    const status = await fetchMsGraphAppStatus();
    setConnecting(null);
    setMsGraphAppId(status?.workspaceOwned ? (status.clientId ?? "") : "");
    setMsGraphAppSecret("");
    setMsGraphTenantId(status?.workspaceOwned ? (status.tenantId ?? "") : "");
    setGuestConsent(null);
    setMsGraphConnectOpts({ instanceId: c.connectorInstanceId, chatOnly: c.msGraphChatOnly });
    setShowMsGraphForm(rid);
    revealConnectForm(rid);
    if (!status) setMsGraphError(tc.msgraph.errSave);
  }

  function beginMsGraphConsent(rid: string, input: MsGraphConsent) {
    if (input.opts?.chatOnly && !msGraphFixedTenant(input.tenant)) {
      setGuestTenant("");
      setGuestConsent({ rid, consent: input });
      setShowMsGraphForm(null);
      setConnecting(null);
      revealConnectForm(rid);
      return;
    }
    startMsGraphAuthorize(input);
  }

  function startMsGraphAuthorize(input: MsGraphConsent, archiveTenantId?: string) {
    const nonce = armConnectorOauthState();
    window.location.href = buildMsGraphAuthorizeUrl({
      clientId: input.clientId,
      tenant: msGraphFixedTenant(input.tenant) ?? archiveTenantId ?? input.tenant,
      scopes: msGraphScopes(input.opts?.chatOnly),
      redirectUri: `${window.location.origin}/api/auth/callback/msgraph`,
      state: buildConnectorState({
        connector: input.opts?.chatOnly ? "msgraph-archive" : "msgraph",
        archiveTenantId,
        workspaceId,
        createNew: !!input.opts?.addAnother,
        instanceId: input.opts?.instanceId,
        nonce,
        continuation: currentSetupContinuation(),
      }),
    });
  }

  /** Save the workspace's registration, then continue straight into consent. */
  async function saveMsGraphApp(c: Connector) {
    const clientId = msgraphAppId.trim();
    const clientSecret = msgraphAppSecret.trim();
    if (!clientId || !clientSecret) return;
    const rid = rowId(c);
    setConnecting(rid);
    setMsGraphError(null);
    try {
      const res = await authFetch(`${API_URL}/api/connectors/msgraph/app-credentials`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          clientId,
          clientSecret,
          tenantId: msgraphTenantId.trim() || null,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        // 403 is the one failure with a specific remedy (ask an owner), so it
        // gets its own sentence rather than the generic save error.
        setMsGraphError(
          body.error === "not_admin" || body.error === "not_member"
            ? tc.msgraph.errNotAdmin
            : tc.msgraph.errSave,
        );
        setConnecting(null);
        return;
      }
      const saved = (await res.json()) as { clientId?: string; tenantId?: string | null };
      beginMsGraphConsent(rid, {
        clientId: saved.clientId ?? clientId,
        tenant: saved.tenantId ?? (msgraphTenantId.trim() || null),
        opts: msgraphConnectOpts,
      });
    } catch {
      setMsGraphError(tc.msgraph.errSave);
      setConnecting(null);
    }
  }

  /** Drop the workspace registration. Live connections keep working - their
   *  app pair travels in the grant envelope, not in this row. */
  async function removeMsGraphApp() {
    const ok = await confirmDialog({
      title: tc.msgraph.removeTitle,
      description: tc.msgraph.removeBody,
      confirmLabel: tc.msgraph.removeConfirm,
      variant: "destructive",
    });
    if (!ok) return;
    try {
      const res = await authFetch(
        `${API_URL}/api/connectors/msgraph/app-credentials?workspaceId=${encodeURIComponent(workspaceId)}`,
        { method: "DELETE" },
      );
      if (!res.ok) {
        setMsGraphError(tc.msgraph.errSave);
        return;
      }
      await fetchMsGraphAppStatus();
      setMsGraphAppId("");
      setMsGraphAppSecret("");
      setMsGraphTenantId("");
    } catch {
      setMsGraphError(tc.msgraph.errSave);
    }
  }

  function closeMsGraphForm() {
    setShowMsGraphForm(null);
    setMsGraphAppId("");
    setMsGraphAppSecret("");
    setMsGraphTenantId("");
    setMsGraphError(null);
    setMsGraphShowHelp(false);
    setMsGraphConnectOpts(null);
  }


  /**
   * The connector-specific settings body — custom MCP, CLI, Calendar, Drive.
   * Rendered by BOTH detail panels: the owner panel puts it behind its Settings
   * tab, the workspace-owned panel behind its Settings disclosure. Extracted
   * rather than copied, so an edit here cannot reach one panel and miss the
   * other. `cfg` decides whether reads/writes go to the provider-keyed or the
   * instance-scoped config route — see `configTarget`.
   * Spec: docs/architecture/integrations/connector-configuration.md.
   */
  function connectorSettingsBody(sel: Connector, rid: string) {
    const cfg = configTarget(sel);
    // A workspace-owned row reaches its `connector_instance.config` through the
    // instance-scoped pair (see `configTarget`), but the custom-MCP identity
    // routes (`PATCH /custom/:id`, `POST /custom/:id/test`) and the CLI routes
    // (`GET|PATCH /cli/:id`) still resolve through the user-scoped shim, so they
    // 404 for a row whose `user_id` is NULL. Rendering those editors here would
    // reproduce the exact failure this whole surface exists to prevent — a form
    // that saves into the void — so they are withheld with a reason until the
    // routes learn workspace scope. Config-only toggles below are unaffected.
    const wsOwned = cfg.path.startsWith("instances/");
    return (
      <>
    {connectorHasWorkspaceContext(sel, exposedGrants) && sel.connectorInstanceId && (
      <ConnectorContextBinding
        workspaceId={workspaceId}
        instanceId={sel.connectorInstanceId}
      />
    )}
    {/* Settings tab — custom connector or built-in config */}
    {sel.custom && !wsOwned && (
      <div className="space-y-3">
        <input
          type="text" placeholder={tc.namePlaceholder} value={editName}
          onChange={(e) => setEditName(e.target.value)}
          className="w-full text-[16px] md:text-sm bg-background border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
        />
        <input
          type="url" placeholder={tc.remoteUrlPlaceholder} value={editUrl}
          onChange={(e) => setEditUrl(e.target.value)}
          className="w-full text-[16px] md:text-sm bg-background border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
        />
        <ConnectorAuthSection
          fieldClass="w-full text-[16px] md:text-sm bg-background border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
          authType={editAuthType} onAuthType={setEditAuthType}
          oauthId={editOauthId} onOauthId={setEditOauthId}
          oauthSecret={editOauthSecret} onOauthSecret={setEditOauthSecret}
          cloudflareId={editCloudflareId} onCloudflareId={setEditCloudflareId}
          cloudflareSecret={editCloudflareSecret} onCloudflareSecret={setEditCloudflareSecret}
          bearerToken={editBearerToken} onBearerToken={setEditBearerToken}
          headerName={editHeaderName} onHeaderName={setEditHeaderName}
          headerValue={editHeaderValue} onHeaderValue={setEditHeaderValue}
          editing={editAuthType === (sel.authType ?? "none")}
          error={editAuthError}
        />
        {(() => {
          const probe = probeState[sel.id];
          if (!probe) return null;
          if (probe.status === "testing") {
            return <div className="text-[11px] text-muted-foreground">{tc.testingConnection}</div>;
          }
          if (probe.status === "ok") {
            return (
              <div className="text-[11px] text-emerald-600 dark:text-emerald-400">
                {tc.testOk.replace("{count}", String(probe.toolCount ?? 0))}
              </div>
            );
          }
          return (
            <div className="text-[11px] text-destructive bg-destructive/10 border border-destructive/30 rounded-lg px-3 py-2">
              {tc.testFailed.replace("{error}", probe.error ?? "")}
            </div>
          );
        })()}
        <div className="flex items-center justify-end gap-2">
          <button
            onClick={() => handleTestConnection(sel.id, {
              connectorInstanceId: sel.connectorInstanceId,
              // A successful recovery from disconnected is a real connect.
              // Retesting an already-connected connector must not undo a
              // deliberate workspace revoke.
              exposeOnSuccess: !sel.connected,
            })}
            disabled={probeState[sel.id]?.status === "testing"}
            className="text-xs font-medium border border-border px-4 py-1.5 rounded-lg text-muted-foreground hover:bg-muted disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
          >
            {tc.testConnection}
          </button>
          <button
            onClick={() => handleSaveCustom(sel.id)}
            disabled={!editName.trim() || !editUrl.trim()}
            className="text-xs font-medium bg-action text-action-foreground px-4 py-1.5 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
          >
            {tc.saveBtn}
          </button>
        </div>
        {configMap[cfg.key] !== undefined && (
          <PreflightHeadersSection
            key={sel.id}
            initial={readPreflightHeaders(configMap[cfg.key])}
            onSave={(rows) => saveConfig(cfg, { preflightHeaders: rows })}
          />
        )}
        {configMap[cfg.key] !== undefined && (
          <ActorIdentityToggle
            key={`actor-${sel.id}`}
            initial={configMap[cfg.key]?.sendActorIdentity === true}
            hasAuth={!!sel.authType && sel.authType !== "none"}
            onSave={(enabled) => saveConfig(cfg, { sendActorIdentity: enabled })}
          />
        )}
        {configMap[cfg.key] !== undefined && (
          <MediaTokenToggle
            key={`media-${sel.id}`}
            initial={configMap[cfg.key]?.sendMediaToken === true}
            onSave={(enabled) => saveConfig(cfg, { sendMediaToken: enabled })}
          />
        )}
      </div>
    )}

    {sel.id === "cli" && wsOwned && (
      <p className="text-[11px] text-muted-foreground">{tc.wsOwnedEditorUnavailable}</p>
    )}
    {sel.id === "cli" && !wsOwned && sel.connectorInstanceId && (
      <div className="space-y-2">
        <input type="text" placeholder={tc.cli.labelPlaceholder} value={cliLabel} onChange={(e) => setCliLabel(e.target.value)} className="w-full text-[16px] md:text-sm bg-background border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30" />
        <input type="text" placeholder={tc.cli.pathPlaceholder} value={cliBinaryPath} onChange={(e) => setCliBinaryPath(e.target.value)} className="w-full text-[16px] md:text-sm font-mono bg-background border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30" />
        <input type="text" placeholder={tc.cli.argsPlaceholder} value={cliArgs} onChange={(e) => setCliArgs(e.target.value)} className="w-full text-[16px] md:text-sm font-mono bg-background border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30" />
        <input type="text" placeholder={tc.cli.cwdPlaceholder} value={cliCwd} onChange={(e) => setCliCwd(e.target.value)} className="w-full text-[16px] md:text-sm font-mono bg-background border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30" />
        <input type="number" min={1000} max={300000} step={1000} placeholder={tc.cli.timeoutPlaceholder} value={cliTimeoutMs} onChange={(e) => setCliTimeoutMs(e.target.value)} className="w-full text-[16px] md:text-sm font-mono bg-background border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30" />
        {cliEnvKeys.length > 0 && <p className="text-[11px] text-muted-foreground">{tc.cli.envKeys.replace("{keys}", cliEnvKeys.join(", "))}</p>}
        <p className="text-[11px] text-muted-foreground">{tc.cli.updateNote}</p>
        {cliError && <p className="text-xs text-destructive">{cliError}</p>}
        <button onClick={() => handleUpdateCli(sel)} disabled={!cliLabel.trim() || !cliBinaryPath.trim() || connecting === rid} className="text-xs font-medium bg-action text-action-foreground px-3 py-1.5 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0">
          {connecting === rid ? tc.cli.connectingBtn : tc.cli.updateBtn}
        </button>
      </div>
    )}

    {/* Google Calendar settings */}
    {sel.id === "gcal" && !sel.custom && (
      <div className="space-y-4 py-1">
        <div className="flex items-center justify-between">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium">{tc.gcalNotifyTitle}</div>
            <div className="text-[11px] text-muted-foreground mt-0.5">
              {tc.gcalNotifyDesc}
            </div>
          </div>
          <div className="flex items-center bg-muted rounded-md p-0.5 shrink-0">
            {([
              { value: "all", label: tc.gcalNotifyAll },
              { value: "externalOnly", label: tc.gcalNotifyExternal },
              { value: "none", label: tc.gcalNotifyNone },
            ] as const).map(({ value, label }) => (
              <button
                key={value}
                onClick={() => saveConfig(cfg, { sendUpdates: value })}
                className={`text-[11px] font-medium px-2.5 h-9 sm:h-6 py-0.5 rounded transition-colors ${
                  (configMap[cfg.key]?.sendUpdates ?? "all") === value
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
    )}

    {/* Google Drive settings — authorized files (Picker-managed) */}
    {sel.id === "gdrive" && !sel.custom && (
      sel.driveAccessMode === "full_drive_readonly" ? (
        <div className="space-y-1 py-1">
          <div className="text-[13px] font-medium">{tc.gdriveConnect.fullAccessTitle}</div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">{tc.gdriveConnect.fullAccessDesc}</p>
          {sel.connectorInstanceId && (
            <>
              <GDriveCatalogScopePanel
                workspaceId={workspaceId}
                connectorInstanceId={sel.connectorInstanceId}
              />
              <GDriveEnrichmentImport
                workspaceId={workspaceId}
                connectorInstanceId={sel.connectorInstanceId}
              />
            </>
          )}
        </div>
      ) : <GDriveAuthorizedFiles connectorInstanceId={sel.connectorInstanceId} />
    )}
      </>
    );
  }

  // ── Connector configuration, rendered by BOTH detail panels ──────
  //
  // The page draws a connector two different ways - the owner panel and the
  // workspace-owned panel (`readonly && source === 'team_native'`, which is
  // what an instance becomes after Transfer). Configuration belongs to the
  // CONNECTOR, not to whoever happens to hold the instance, so anything a
  // member needs in order to change how the connector talks to its provider
  // has to render in both. Writing it into one panel only means Transfer
  // silently removes it - the connector still works, but nobody can fix it
  // when the provider-side registration changes.
  //
  // These two renderers exist so that guarantee survives edits: the owner
  // panel and the workspace panel call the SAME code, so a change to the
  // editor cannot land in one place and miss the other.
  // See docs/architecture/integrations/connector-configuration.md.

  /** The "Edit app registration" affordance. Lives in each panel's action row. */
  function msGraphConfigButton(sel: Connector, rid: string) {
    if (sel.id !== "msgraph" || showMsGraphForm === rid) return null;
    return (
      <button
        type="button"
        onClick={() => void openMsGraphAppEditor(sel)}
        disabled={connecting === rid}
        className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:text-foreground hover:border-primary/30 transition-colors disabled:opacity-50 min-h-11 sm:min-h-0"
      >
        {tc.msgraph.editLink}
      </button>
    );
  }

  /**
   * The Entra app-registration form. Public ids can be loaded for editing; the
   * secret is always write-only. The registration is workspace-scoped
   * (`connector_app_credentials`) and outlives every instance, so this must
   * stay reachable independently of the Connect / Remove / Transfer lifecycle.
   */
  function msGraphConfigForm(sel: Connector, rid: string) {
    if (sel.id !== "msgraph" || showMsGraphForm !== rid) return null;
    return (
      <div className="space-y-2">
        <p className="text-xs text-muted-foreground">{tc.msgraph.formHelp}</p>
        {msgraphStatus?.workspaceOwned && (
          <p className="text-[11px] text-muted-foreground">
            {tc.msgraph.workspaceCredentialNote}
          </p>
        )}
        <input
          type="text"
          placeholder={tc.msgraph.appIdPlaceholder}
          value={msgraphAppId}
          onChange={(e) => setMsGraphAppId(e.target.value)}
          autoComplete="off"
          autoFocus={!isPhoneViewport()}
          className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
        />
        <input
          type="password"
          placeholder={tc.msgraph.appSecretPlaceholder}
          value={msgraphAppSecret}
          onChange={(e) => setMsGraphAppSecret(e.target.value)}
          autoComplete="off"
          className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
        />
        <input
          type="text"
          placeholder={tc.msgraph.tenantPlaceholder}
          value={msgraphTenantId}
          onChange={(e) => setMsGraphTenantId(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") saveMsGraphApp(sel); }}
          autoComplete="off"
          className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
        />
        <p className="text-[11px] text-muted-foreground">{tc.msgraph.tenantHelp}</p>
        {/* Where the values come from. The admin has to register the app and
            allow our redirect URI before any of this works, so the redirect
            URI is shown verbatim to copy. */}
        <button
          onClick={() => setMsGraphShowHelp((v) => !v)}
          className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground transition-colors"
        >
          {tc.msgraph.helpTitle}
        </button>
        {msgraphShowHelp && (
          <div className="space-y-1">
            <p className="text-[11px] text-muted-foreground">{tc.msgraph.helpBody}</p>
            <p className="text-[11px] text-muted-foreground">
              {tc.msgraph.helpRedirect}
              <span className="font-medium text-foreground break-all">
                {typeof window === "undefined" ? "" : `${window.location.origin}/api/auth/callback/msgraph`}
              </span>
            </p>
            <p className="text-[11px] text-muted-foreground">{msgraphConnectOpts?.chatOnly ? tc.msgraph.archiveScopes : tc.msgraph.helpScopes}</p>
            {!msgraphConnectOpts?.chatOnly && <p className="text-[11px] text-muted-foreground">{tc.msgraph.helpConsent}</p>}
          </div>
        )}
        {msgraphError && <p className="text-xs text-destructive">{msgraphError}</p>}
        <div className="flex gap-2">
          <button
            onClick={closeMsGraphForm}
            className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:bg-muted transition-colors min-h-11 sm:min-h-0"
          >
            {tc.cancel}
          </button>
          <button
            onClick={() => saveMsGraphApp(sel)}
            disabled={!msgraphAppId.trim() || !msgraphAppSecret.trim() || connecting === rid}
            className="text-xs font-medium bg-action text-action-foreground px-3 py-1 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
          >
            {connecting === rid ? tc.msgraph.connectingBtn : tc.msgraph.connectBtn}
          </button>
        </div>
        {/* Only offered once a workspace row exists: removing falls the
            workspace back to deployment config, and live connections are
            unaffected (their app pair rides in the grant envelope, not in
            this row). */}
        {msgraphStatus?.workspaceOwned && (
          <button
            onClick={removeMsGraphApp}
            className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground transition-colors"
          >
            {tc.msgraph.removeLink}
          </button>
        )}
      </div>
    );
  }

  async function startShopifyByoConnect(c: Connector) {
    const shopDomain = await resolveEffectiveShopDomain();
    if (!shopDomain) {
      setShopifyResolveFailed(true);
      setShopifyError(tc.shopify.errDomain);
      return;
    }
    const clientId = shopifyAppId.trim();
    const clientSecret = shopifyAppSecret.trim();
    if (!clientId || !clientSecret) return;
    // The client id and the secret are easy to swap; only the secret is
    // shpss_-prefixed, so a swapped pair is catchable before any round trip.
    if (isShpssPrefixed(clientId)) {
      setShopifyError(tc.shopify.errAppFieldsSwapped);
      return;
    }
    const rid = rowId(c);
    const opts = shopifyConnectOpts;
    setConnecting(rid);
    setShopifyError(null);
    try {
      const res = await authFetch(`${API_URL}/api/connectors/shopify/app-credentials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shopDomain,
          clientId,
          clientSecret,
          // Reconnect re-points the existing row; add-another gets a fresh one.
          ...(opts?.addAnother ? {} : { instanceId: opts?.instanceId ?? c.connectorInstanceId }),
        }),
      });
      if (!res.ok) {
        setShopifyError(tc.shopify.errAppCredentials);
        setConnecting(null);
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { connectorInstanceId?: string };
      const instanceId = data.connectorInstanceId;
      if (!instanceId) {
        setShopifyError(tc.shopify.errAppCredentials);
        setConnecting(null);
        return;
      }
      // Hop 2: consent against the merchant's own app. `state` carries the
      // instanceId so the callback knows whose credentials to exchange with.
      const nonce = armConnectorOauthState();
      const sp = new URLSearchParams({
        client_id: clientId,
        scope: (OFFICIAL_OAUTH_SCOPES.shopify ?? []).join(","),
        redirect_uri: `${window.location.origin}/api/auth/callback/shopify`,
        state: buildConnectorState({ connector: "shopify", workspaceId, instanceId, nonce }),
      });
      window.location.href = `https://${shopDomain}/admin/oauth/authorize?${sp}`;
    } catch {
      setShopifyError(tc.shopify.errAppCredentials);
      setConnecting(null);
    }
  }

  // Shopify pasted Admin API token — the legacy escape hatch, for stores that
  // still have a pre-2026 admin-created custom app. The server probes the token
  // against `shop { name myshopifyDomain }` before storing anything, so a bad
  // paste fails here rather than at the first tool call.
  async function handleSaveShopifyToken(c: Connector) {
    const shopDomain = await resolveEffectiveShopDomain();
    if (!shopDomain) {
      setShopifyResolveFailed(true);
      setShopifyError(tc.shopify.errDomain);
      return;
    }
    if (!shopifyToken.trim()) return;
    // Catch the API secret key before spending a round trip. Shopify would
    // answer 401 and the generic "rejected" message would not tell the user
    // that they pasted the right-looking credential from the wrong field.
    if (isShpssPrefixed(shopifyToken)) {
      setShopifyError(tc.shopify.errSecretPasted);
      return;
    }
    const rid = rowId(c);
    const opts = shopifyConnectOpts;
    setConnecting(rid);
    setShopifyError(null);
    try {
      const instanceId = opts?.instanceId ?? c.connectorInstanceId;
      const res = await authFetch(`${API_URL}/api/connectors/shopify/store-credentials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shopifyTokens: { accessToken: shopifyToken.trim(), shopDomain },
          // The shop domain plays the connectedEmail role in the Settings UI.
          email: shopDomain,
          ...(opts?.addAnother ? { createNew: true, label: shopDomain } : instanceId ? { instanceId } : {}),
        }),
      });
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { connectorInstanceId?: string };
        mutateConnectors((prev) => prev.map((x) => (isSameRow(x, c) ? { ...x, connected: true } : x)));
        setShowShopifyForm(null);
        setShopifyDomain(""); setShopifyToken(""); setShopifyConnectOpts(null);
        setShopifyResolved(null); setShopifyResolving(false); setShopifyResolveFailed(false);
        setShopifyShowHelp(false);
        setSelected(rid);
        loadTools(c.id);
        fetchConnectors();
        setJustConnected({ slug: c.id, instanceId: data.connectorInstanceId ?? c.connectorInstanceId });
      } else {
        // The server rejected the token itself (it tried it against the store),
        // which is a different fix for the user than a domain/network problem.
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setShopifyError(
          body.error === "invalid_token" ? tc.shopify.errInvalidToken : tc.shopify.errSave,
        );
      }
    } catch {
      setShopifyError(tc.shopify.errSave);
    }
    setConnecting(null);
  }

  function closeWordPressForm() {
    setShowWordPressForm(null);
    setWordpressSiteUrl("");
    setWordpressUsername("");
    setWordpressApplicationPassword("");
    setWordpressError(null);
    setWordpressShowHelp(false);
    setWordpressConnectOpts(null);
  }

  async function handleSaveWordPress(c: Connector) {
    const siteUrl = wordpressSiteUrl.trim();
    const username = wordpressUsername.trim();
    const applicationPassword = wordpressApplicationPassword.trim();
    if (!siteUrl || !username || !applicationPassword) return;
    const rid = rowId(c);
    const opts = wordpressConnectOpts;
    setConnecting(rid);
    setWordpressError(null);
    try {
      const instanceId = opts?.instanceId ?? c.connectorInstanceId;
      const response = await authFetch(`${API_URL}/api/connectors/wordpress/store-credentials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          wordpressCredentials: { siteUrl, username, applicationPassword },
          ...(opts?.addAnother ? { createNew: true } : instanceId ? { instanceId } : {}),
        }),
      });
      if (response.ok) {
        const data = (await response.json().catch(() => ({}))) as { connectorInstanceId?: string };
        mutateConnectors((prev) => prev.map((item) => (isSameRow(item, c) ? { ...item, connected: true } : item)));
        closeWordPressForm();
        setSelected(rid);
        loadTools(c.id);
        fetchConnectors();
        setJustConnected({ slug: c.id, instanceId: data.connectorInstanceId ?? c.connectorInstanceId });
      } else {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        setWordpressError(
          body.error === "bridge_required" ? tc.wordpress.errBridge :
          body.error === "invalid_credentials" ? tc.wordpress.errCredentials :
          body.error === "forbidden" ? tc.wordpress.errForbidden :
          body.error === "invalid_site_url" ? tc.wordpress.errSiteUrl :
          tc.wordpress.errSave,
        );
      }
    } catch {
      setWordpressError(tc.wordpress.errSave);
    }
    setConnecting(null);
  }

  function closeGscForm() {
    setShowGscForm(null);
    setGscKeyJson("");
    setGscDefaultSite("");
    setGscError(null);
    setGscShowHelp(false);
    setGscConnectOpts(null);
  }

  async function handleSaveGsc(c: Connector) {
    const keyJson = gscKeyJson.trim();
    const defaultSite = gscDefaultSite.trim();
    if (!keyJson) return;
    const rid = rowId(c);
    const opts = gscConnectOpts;
    setConnecting(rid);
    setGscError(null);
    try {
      const instanceId = opts?.instanceId ?? c.connectorInstanceId;
      const response = await authFetch(`${API_URL}/api/connectors/gsc/store-credentials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          gscCredentials: { keyJson, ...(defaultSite ? { defaultSite } : {}) },
          ...(opts?.addAnother ? { createNew: true } : instanceId ? { instanceId } : {}),
        }),
      });
      if (response.ok) {
        const data = (await response.json().catch(() => ({}))) as { connectorInstanceId?: string };
        mutateConnectors((prev) => prev.map((item) => (isSameRow(item, c) ? { ...item, connected: true } : item)));
        closeGscForm();
        setSelected(rid);
        loadTools(c.id);
        fetchConnectors();
        setJustConnected({ slug: c.id, instanceId: data.connectorInstanceId ?? c.connectorInstanceId });
      } else {
        const body = (await response.json().catch(() => ({}))) as { error?: string; clientEmail?: string };
        setGscError(
          body.error === "invalid_key_json" ? tc.gsc.errKeyJson :
          body.error === "invalid_credentials" ? tc.gsc.errCredentials :
          body.error === "no_properties" ? tc.gsc.errNoProperties.replace("{email}", body.clientEmail ?? "the service account") :
          body.error === "unknown_property" ? tc.gsc.errUnknownProperty :
          body.error === "forbidden" ? tc.gsc.errForbidden :
          tc.gsc.errSave,
        );
      }
    } catch {
      setGscError(tc.gsc.errSave);
    }
    setConnecting(null);
  }

  // Connect the workspace's own GCS bucket. The server validates the key with
  // a write/read/delete probe before persisting, so a bad key surfaces here.
  async function handleSaveGcs(c: Connector) {
    if (!gcsKey.trim() || !gcsBucket.trim()) return;
    const rid = rowId(c);
    setConnecting(rid);
    setGcsError(null);
    try {
      const res = await authFetch(`${API_URL}/api/connectors/gcs/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          serviceAccountKey: gcsKey.trim(),
          bucket: gcsBucket.trim(),
          projectId: gcsProjectId.trim() || undefined,
        }),
      });
      if (res.ok) {
        mutateConnectors((prev) => prev.map((x) => (isSameRow(x, c) ? { ...x, connected: true } : x)));
        setSelected(rid);
        setShowGcsForm(null);
        setGcsKey(""); setGcsBucket(""); setGcsProjectId("");
        fetchConnectors();
      } else {
        const data = (await res.json().catch(() => ({}))) as { code?: string };
        setGcsError(
          data.code === "permission_denied" ? tc.gcs.errPermission
          : data.code === "bucket_unreachable" ? tc.gcs.errBucket
          : data.code === "invalid_key" ? tc.gcs.errKey
          : tc.gcs.errGeneric,
        );
      }
    } catch {
      setGcsError(tc.gcs.errGeneric);
    }
    setConnecting(null);
  }

  // Resolve the mail server from the address domain's MX records (on blur).
  // A recognized preset shows "Detected: ..." with hosts collapsed under
  // Advanced; an unrecognized one expands the host/port fields.
  async function handleResolveImapPreset() {
    const email = imapEmail.trim();
    if (!email.includes("@")) return;
    setImapDetecting(true);
    try {
      const res = await authFetch(`${API_URL}/api/connectors/imap/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        preset?: { presetId: string; imapHost: string; imapPort: number; smtpHost: string; smtpPort: number } | null;
      };
      const preset = res.ok ? data.preset ?? null : null;
      setImapPreset(preset ? { presetId: preset.presetId } : null);
      setImapResolved(true);
      if (preset) {
        setImapHostIn(preset.imapHost);
        setImapPortIn(String(preset.imapPort));
        setImapSmtpHostIn(preset.smtpHost);
        setImapSmtpPortIn(String(preset.smtpPort));
      } else {
        setImapShowAdvanced(true);
      }
    } catch {
      setImapPreset(null);
      setImapResolved(true);
      setImapShowAdvanced(true);
    }
    setImapDetecting(false);
  }

  // Connect the company mailbox. The server verifies the credential live
  // (IMAP login + SMTP verify) before persisting, so a wrong password or an
  // admin-gated account surfaces here as a NAMED error, and nothing dead is
  // ever stored.
  async function handleSaveImap(c: Connector) {
    const email = imapEmail.trim();
    if (!email.includes("@") || !imapPassword) return;
    const rid = rowId(c);
    setConnecting(rid);
    setImapError(null);
    const explicitHosts =
      imapHostIn.trim() && imapSmtpHostIn.trim()
        ? {
            imapHost: imapHostIn.trim(),
            imapPort: Number(imapPortIn) || 993,
            smtpHost: imapSmtpHostIn.trim(),
            smtpPort: Number(imapSmtpPortIn) || 465,
          }
        : {};
    try {
      const res = await authFetch(`${API_URL}/api/connectors/imap/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, appPassword: imapPassword, ...explicitHosts }),
      });
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { connectorInstanceId?: string };
        mutateConnectors((prev) => prev.map((x) => (isSameRow(x, c) ? { ...x, connected: true } : x)));
        setSelected(rid);
        setShowImapForm(null);
        setImapEmail(""); setImapPassword(""); setImapPreset(null); setImapResolved(false);
        setImapShowAdvanced(false); setImapShowHelp(false);
        setImapHostIn(""); setImapPortIn("993"); setImapSmtpHostIn(""); setImapSmtpPortIn("465");
        fetchConnectors();
        // Multi-account: a new address adds a mailbox, the same address
        // reconnects; the returned instanceId targets whichever it was.
        setJustConnected({ slug: c.id, instanceId: data.connectorInstanceId ?? c.connectorInstanceId });
      } else {
        const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
        if (data.error === "hosts_required") {
          setImapShowAdvanced(true);
          setImapError(tc.imap.errHostsRequired);
        } else {
          setImapError(
            data.code === "auth_failed" ? tc.imap.errAuth
            : data.code === "access_disabled" ? tc.imap.errAccessDisabled
            : data.code === "unreachable" ? tc.imap.errUnreachable
            : tc.imap.errGeneric,
          );
        }
      }
    } catch {
      setImapError(tc.imap.errGeneric);
    }
    setConnecting(null);
  }

  // Connect the workspace's own S3-compatible bucket. The server validates the
  // keys with a write/read/delete probe before persisting, so bad keys or a
  // wrong endpoint surface here.
  async function handleSaveS3(c: Connector) {
    if (!s3Bucket.trim() || !s3AccessKeyId.trim() || !s3SecretKey.trim()) return;
    const rid = rowId(c);
    setConnecting(rid);
    setS3Error(null);
    try {
      const res = await authFetch(`${API_URL}/api/connectors/s3/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          bucket: s3Bucket.trim(),
          region: s3Region.trim() || undefined,
          endpoint: s3Endpoint.trim() || undefined,
          accessKeyId: s3AccessKeyId.trim(),
          secretAccessKey: s3SecretKey,
        }),
      });
      if (res.ok) {
        mutateConnectors((prev) => prev.map((x) => (isSameRow(x, c) ? { ...x, connected: true } : x)));
        setSelected(rid);
        setShowS3Form(null);
        setS3Bucket(""); setS3Region(""); setS3Endpoint(""); setS3AccessKeyId(""); setS3SecretKey("");
        fetchConnectors();
      } else {
        const data = (await res.json().catch(() => ({}))) as { code?: string };
        setS3Error(
          data.code === "permission_denied" ? tc.s3.errPermission
          : data.code === "bucket_unreachable" ? tc.s3.errBucket
          : data.code === "invalid_key" ? tc.s3.errKey
          : tc.s3.errGeneric,
        );
      }
    } catch {
      setS3Error(tc.s3.errGeneric);
    }
    setConnecting(null);
  }

  type LocalPreflight = { fileCount: number; totalBytes: number; truncated: boolean };
  type LocalImportResult = {
    created: number;
    updated: number;
    unchanged: number;
    retracted: number;
    skipped: number;
  };

  function localByteCount(bytes: number): string {
    if (bytes < 1024) return `${bytes.toLocaleString()} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let value = bytes / 1024;
    let unit = units[0];
    for (let index = 1; index < units.length && value >= 1024; index++) {
      value /= 1024;
      unit = units[index];
    }
    return `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
  }

  async function preflightLocal(path?: string): Promise<LocalPreflight | null> {
    const res = await authFetch(`${API_URL}/api/connectors/local/preflight`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId, ...(path ? { path } : {}) }),
    });
    if (!res.ok) return null;
    return res.json() as Promise<LocalPreflight>;
  }

  async function confirmLocalImport(preflight: LocalPreflight, syncing = false): Promise<boolean> {
    if (preflight.truncated) {
      setLocalDirError(tc.local.errLimit);
      setLocalDirNotice(tc.local.errLimit);
      return false;
    }
    return confirmDialog({
      title: tc.local.confirmTitle,
      description: tc.local.confirmDesc
        .replace("{count}", preflight.fileCount.toLocaleString())
        .replace("{bytes}", localByteCount(preflight.totalBytes)),
      confirmLabel: syncing ? tc.local.confirmSyncBtn : tc.local.confirmBtn,
      cancelLabel: tc.cancel,
    });
  }

  function localImportNotice(result: LocalImportResult): string {
    return tc.local.importDone
      .replace("{created}", result.created.toLocaleString())
      .replace("{updated}", result.updated.toLocaleString())
      .replace("{unchanged}", result.unchanged.toLocaleString())
      .replace("{retracted}", result.retracted.toLocaleString())
      .replace("{skipped}", result.skipped.toLocaleString());
  }

  async function importLocalDirectory(): Promise<LocalImportResult | null> {
    const res = await authFetch(`${API_URL}/api/connectors/local/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId }),
    });
    if (!res.ok) return null;
    return res.json() as Promise<LocalImportResult>;
  }

  async function handleSaveLocal(c: Connector) {
    const path = localDirPath.trim();
    if (!path) return;
    if (!workspaceId) {
      setLocalDirError(tc.local.errGeneric);
      return;
    }
    const rid = rowId(c);
    setConnecting(rid);
    setLocalDirError(null);
    setLocalDirNotice(null);
    try {
      const preflight = await preflightLocal(path);
      if (!preflight) {
        setLocalDirError(tc.local.errScan);
        return;
      }
      if (!(await confirmLocalImport(preflight))) return;

      const res = await authFetch(`${API_URL}/api/connectors/local/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId, path }),
      });
      if (!res.ok) {
        setLocalDirError(tc.local.errGeneric);
        return;
      }

      mutateConnectors((prev) => prev.map((x) => (isSameRow(x, c) ? { ...x, connected: true } : x)));
      setSelected(rid);
      setShowLocalForm(null);
      setLocalDirPath("");
      const imported = await importLocalDirectory();
      setLocalDirNotice(imported ? localImportNotice(imported) : tc.local.errImport);
      fetchConnectors();
    } catch {
      setLocalDirError(tc.local.errGeneric);
    } finally {
      setConnecting(null);
    }
  }

  async function handleSyncLocal(c: Connector) {
    if (!workspaceId) return;
    const rid = rowId(c);
    setConnecting(rid);
    setLocalDirError(null);
    setLocalDirNotice(null);
    try {
      const preflight = await preflightLocal();
      if (!preflight) {
        setLocalDirNotice(tc.local.errScan);
        return;
      }
      if (!(await confirmLocalImport(preflight, true))) return;
      const imported = await importLocalDirectory();
      setLocalDirNotice(imported ? localImportNotice(imported) : tc.local.errImport);
    } catch {
      setLocalDirNotice(tc.local.errImport);
    } finally {
      setConnecting(null);
    }
  }

  async function handleSaveCli(c: Connector) {
    if (!newCliLabel.trim() || !newCliBinaryPath.trim()) return;
    const rid = rowId(c);
    setConnecting(rid);
    setNewCliError(null);
    try {
      const res = await authFetch(`${API_URL}/api/connectors/cli/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label: newCliLabel.trim(),
          binaryPath: newCliBinaryPath.trim(),
          args: newCliArgs.trim() ? newCliArgs.trim().split(/\s+/) : undefined,
          cwd: newCliCwd.trim() || undefined,
        }),
      });
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { connectorInstanceId?: string };
        setShowCliForm(null);
        setNewCliLabel(""); setNewCliBinaryPath(""); setNewCliArgs(""); setNewCliCwd("");
        fetchConnectors();
        if (data.connectorInstanceId) {
          setSelected(data.connectorInstanceId);
          setJustConnected({ slug: c.id, instanceId: data.connectorInstanceId });
        }
      } else {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setNewCliError(data.error ?? tc.cli.errGeneric);
      }
    } catch {
      setNewCliError(tc.cli.errGeneric);
    }
    setConnecting(null);
  }

  async function handleUpdateCli(c: Connector) {
    if (!c.connectorInstanceId || !cliLabel.trim() || !cliBinaryPath.trim()) return;
    const rid = rowId(c);
    setConnecting(rid);
    setCliError(null);
    try {
      const res = await authFetch(`${API_URL}/api/connectors/cli/${c.connectorInstanceId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label: cliLabel.trim(),
          binaryPath: cliBinaryPath.trim(),
          args: cliArgs.trim() ? cliArgs.trim().split(/\s+/) : [],
          cwd: cliCwd.trim(),
          timeoutMs: Number(cliTimeoutMs),
        }),
      });
      if (res.ok) {
        setToolsMap((prev) => {
          const next = { ...prev };
          delete next[c.connectorInstanceId!];
          return next;
        });
        await fetchConnectors();
        await loadTools(c.id, c.connectorInstanceId);
      } else {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setCliError(data.error ?? tc.cli.errGeneric);
      }
    } catch {
      setCliError(tc.cli.errGeneric);
    }
    setConnecting(null);
  }

  async function handlePolicyChange(connectorId: string, serverName: string, toolName: string, policy: "allow" | "ask" | "block") {
    setToolsMap((prev) => {
      const entry = prev[connectorId];
      if (!entry) return prev;
      return { ...prev, [connectorId]: { ...entry, tools: entry.tools.map((tool) => (tool.name === toolName ? { ...tool, policy } : tool)) } };
    });
    try {
      const res = await authFetch(`${API_URL}/api/connectors/${connectorId}/tools/policy`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serverName, toolName, policy }),
      });
      if (!res.ok) throw new Error("Failed to update tool policy");
    } catch { loadTools(connectorId); }
  }

  async function handleSaveCustom(id: string) {
    if (!editName.trim() || !editUrl.trim()) return;
    setEditAuthError(null);
    const row = connectors.find((c) => c.id === id);
    const current: CurrentConnectorAuth = {
      authType: row?.authType ?? "none",
      authHeaderName: row?.authHeaderName,
    };
    const built = buildCustomConnectorPayload(
      {
        name: editName, url: editUrl, authType: editAuthType,
        oauthClientId: editOauthId, oauthClientSecret: editOauthSecret,
        cloudflareClientId: editCloudflareId, cloudflareClientSecret: editCloudflareSecret,
        bearerToken: editBearerToken, headerName: editHeaderName, headerValue: editHeaderValue,
      },
      current,
    );
    if (!built.ok) { setEditAuthError(built.error); return; }
    try {
      const res = await authFetch(`${API_URL}/api/connectors/custom/${id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(built.payload),
      });
      if (res.ok) {
        mutateConnectors((prev) => prev.map((c) => c.id === id
          ? {
              ...c,
              name: editName.trim(),
              url: editUrl.trim(),
              authType: editAuthType,
              authHeaderName: editAuthType === "custom_header"
                ? (editHeaderName.trim() || c.authHeaderName)
                : undefined,
            }
          : c));
        // Clear ALL credential inputs (incl. the non-secret OAuth id) so a
        // follow-up save doesn't hit the half-pair-required branch.
        setEditCloudflareId(""); setEditCloudflareSecret("");
        setEditBearerToken(""); setEditOauthId(""); setEditOauthSecret(""); setEditHeaderValue("");
      } else {
        setEditAuthError("saveFailed");
      }
    } catch {
      setEditAuthError("saveFailed");
    }
  }

  async function handleAddCustom() {
    if (!newName.trim() || !newUrl.trim()) return;
    setAddAuthError(null);
    const built = buildCustomConnectorPayload(
      {
        name: newName, url: newUrl, authType: newAuthType,
        oauthClientId: newOauthId, oauthClientSecret: newOauthSecret,
        cloudflareClientId: newCloudflareId, cloudflareClientSecret: newCloudflareSecret,
        bearerToken: newBearerToken, headerName: newHeaderName, headerValue: newHeaderValue,
      },
      null,
    );
    if (!built.ok) { setAddAuthError(built.error); return; }
    try {
      const res = await authFetch(`${API_URL}/api/connectors/custom`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(built.payload),
      });
      if (res.ok) {
        const data = await res.json() as {
          id: string;
          connectorInstanceId?: string;
        };
        mutateConnectors((prev) => [...prev, {
          id: data.id,
          connectorInstanceId: data.connectorInstanceId,
          name: newName.trim(),
          url: newUrl.trim(),
          connected: false,
          custom: true,
          authType: newAuthType,
          authHeaderName: newAuthType === "custom_header" ? newHeaderName.trim() : undefined,
        }]);
        // Probe right away so the row shows a real connection state
        // instead of a silent "Disconnected" the user has to chase. A
        // successful first probe is the custom connector's connect event, so
        // arm the same auto-expose path used by every other in-page connect.
        await handleTestConnection(data.id, {
          connectorInstanceId: data.connectorInstanceId,
          exposeOnSuccess: true,
        });
        // Revalidate after the probe has persisted `connected`; starting this
        // before the probe can let a stale disconnected row win the race.
        void refreshConnectors();
      } else {
        setAddAuthError("saveFailed");
        return;
      }
    } catch {
      setAddAuthError("saveFailed");
      return;
    }
    resetAddForm();
  }

  async function handleTestConnection(
    id: string,
    options?: { connectorInstanceId?: string; exposeOnSuccess?: boolean },
  ) {
    setProbeState((prev) => ({ ...prev, [id]: { status: "testing" } }));
    try {
      const res = await authFetch(`${API_URL}/api/connectors/custom/${id}/test`, { method: "POST" });
      if (!res.ok) throw new Error();
      const data = await res.json() as { ok: boolean; toolCount?: number; error?: string; connected: boolean };
      mutateConnectors((prev) => prev.map((c) => (c.id === id ? { ...c, connected: data.connected } : c)));
      if (data.connected && options?.exposeOnSuccess) {
        setJustConnected({ slug: id, instanceId: options.connectorInstanceId });
      }
      setProbeState((prev) => ({
        ...prev,
        [id]: data.ok ? { status: "ok", toolCount: data.toolCount } : { status: "fail", error: data.error },
      }));
    } catch {
      setProbeState((prev) => ({ ...prev, [id]: { status: "fail" } }));
    }
  }

  async function confirmConnectorRemoval(c: Connector): Promise<boolean> {
    const model = connectorRemovalConfirmationModel(c);
    const copy = tc.removalConfirmation;
    const description = {
      standard: copy.standard,
      ingest: copy.ingest,
      mailArchive: copy.mailArchive,
      remoteStorage: copy.remoteStorage,
      localStorage: copy.localStorage,
    }[model.risk];
    const name = c.label ?? c.name;
    return confirmDialog({
      title: (
        model.action === "disconnect"
          ? copy.disconnectTitle
          : copy.removeTitle
      ).replace("{name}", name),
      description,
      confirmLabel:
        model.action === "disconnect"
          ? copy.disconnectLabel
          : copy.removeLabel,
      cancelLabel: tc.cancel,
      variant: "destructive",
    });
  }

  async function disconnectStorageConnector(c: Connector): Promise<boolean> {
    try {
      const res = await authFetch(`${API_URL}/api/connectors/${c.id}/disconnect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId }),
      });
      if (!res.ok) return false;
      mutateConnectors((prev) =>
        prev.map((x) => (isSameRow(x, c) ? { ...x, connected: false } : x)),
      );
      setSelected(null);
      setDetailOpen(false);
      fetchConnectors();
      return true;
    } catch {
      return false;
    }
  }

  async function handleRemoveCustom(c: Connector) {
    if (!(await confirmConnectorRemoval(c))) return;
    mutateConnectors((prev) => prev.filter((x) => !isSameRow(x, c)));
    setSelected(null);
    setDetailOpen(false);
    // Custom rows are keyed by their provider UUID (== `c.id`), unique per row.
    try { await authFetch(`${API_URL}/api/connectors/custom/${c.id}`, { method: "DELETE" }); } catch {}
  }

  async function handleRemove(c: Connector) {
    const model = connectorRemovalConfirmationModel(c);
    if (!(await confirmConnectorRemoval(c))) return;
    // Storage bindings disconnect instead of deleting the instance, preserving
    // their reconnect/grace semantics. The model is the single verb selector.
    if (model.action === "disconnect") {
      await disconnectStorageConnector(c);
      return;
    }
    mutateConnectors((prev) => prev.filter((x) => !isSameRow(x, c)));
    setSelected(null);
    setDetailOpen(false);
    const url = c.connectorInstanceId
      ? `${API_URL}/api/connectors/instances/${c.connectorInstanceId}`
      : `${API_URL}/api/connectors/${c.id}`;
    try { await authFetch(url, { method: "DELETE" }); } catch {}
    // Reconcile with the server: a built-in whose last instance was just
    // removed comes back as a connect placeholder, and removing the primary
    // promotes the next-oldest instance to canonical — both only surface on a
    // refetch (the optimistic filter above just removed the row locally).
    fetchConnectors();
  }

  // Remove a WORKSPACE-OWNED connector (scope='workspace', source==='team_native')
  // via the clearance-gated workspace route (DELETE .../connectors/:instanceId).
  // Any member cleared for the connector may delete it — but it is a shared
  // resource whose removal stops its tools + any ingestion it feeds for the
  // whole workspace. Storage is disconnected through its provider route so
  // the binding survives for reconnect. [COMP:web/workspace-connector-manage]
  async function handleRemoveWorkspaceConnector(c: Connector) {
    const iid = c.connectorInstanceId;
    if (!iid || !workspaceId) return;
    const model = connectorRemovalConfirmationModel(c);
    if (!(await confirmConnectorRemoval(c))) return;
    setWsManageError(null);
    if (model.action === "disconnect") {
      if (!(await disconnectStorageConnector(c))) {
        setWsManageError(tc.wsManageError);
      }
      return;
    }
    try {
      const res = await authFetch(
        `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/connectors/${iid}`,
        { method: "DELETE" },
      );
      if (!res.ok) throw new Error();
      mutateConnectors((prev) => prev.filter((x) => !isSameRow(x, c)));
      setSelected(null);
      setDetailOpen(false);
      fetchConnectors();
    } catch {
      setWsManageError(tc.wsManageError);
    }
  }

  // ── Workspace-owned connector management handlers ─────────────
  // [COMP:web/workspace-connector-manage]

  // Transfer a PERSONAL connector to the active workspace (ownership change,
  // parallel to "Share with workspace"). One-way; the credential rides along.
  // OAuth connectors surface the caveat that the connector stays signed in as
  // the transferring member until a teammate reconnects it.
  async function handleTransfer(c: Connector) {
    const iid = c.connectorInstanceId;
    if (!iid || !active) return;
    const base = tc.transferConfirmDesc.replace("{name}", active.name);
    const description = c.oauthRequired ? `${base} ${tc.transferConfirmOauthCaveat}` : base;
    const ok = await confirmDialog({
      title: tc.transferConfirmTitle,
      description,
      confirmLabel: tc.transferConfirmBtn,
      variant: "destructive",
    });
    if (!ok) return;
    setTransferringId(iid);
    setTransferError(null);
    try {
      const res = await authFetch(`${API_URL}/api/connector-instances/${iid}/transfer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: active.id }),
      });
      if (!res.ok) throw new Error();
      // Ownership changed: the row leaves Personal and reappears as a managed
      // workspace connector. Keep it selected and refetch both lists + the
      // sensitivity map + its shared tool policy so the new panel renders. (The
      // selection key is unchanged, so the seed effect won't reload these.)
      setSelected(iid);
      fetchConnectors();
      fetchGrants();
      fetchWorkspaceOwnedMeta();
      loadWsToolPolicies(iid);
    } catch {
      setTransferError(iid);
    } finally {
      setTransferringId(null);
    }
  }

  // Reconnect a PAT-style workspace-owned connector by rotating its secret via
  // the clearance-gated credentials route. OAuth connectors don't take a pasted
  // secret, so this form is hidden for them (see the panel).
  async function handleWsReconnect(c: Connector) {
    const iid = c.connectorInstanceId;
    if (!iid || !workspaceId || !wsReconnectSecret.trim()) return;
    setConnecting(rowId(c));
    setWsManageError(null);
    try {
      const res = await authFetch(
        `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/connectors/${iid}/credentials`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientSecret: wsReconnectSecret.trim() }),
        },
      );
      if (!res.ok) throw new Error();
      setWsReconnectId(null);
      setWsReconnectSecret("");
      mutateConnectors((prev) => prev.map((x) => (isSameRow(x, c) ? { ...x, connected: true } : x)));
      fetchConnectors();
    } catch {
      setWsManageError(tc.wsReconnectError);
    } finally {
      setConnecting(null);
    }
  }

  // OAuth-family workspace-owned connectors reconnect by re-running the
  // provider OAuth flow with the target instance id threaded through `state`,
  // so the callback re-points THIS workspace instance instead of minting a
  // personal one. A cleared teammate re-auths onto their own account; the
  // backend clearance check + RLS gate the re-point. See
  // docs/plans/workspace-owned-connector-transfer.md §2B.
  function handleWsOauthReconnect(c: Connector) {
    if (!c.connectorInstanceId) return;
    void handleConnect(c, { instanceId: c.connectorInstanceId });
  }

  // Edit a workspace-owned connector's label + sensitivity (PATCH). The route
  // caps sensitivity at the member's own read ceiling; we reflect the response.
  async function handleWsSaveDetails(c: Connector) {
    const iid = c.connectorInstanceId;
    if (!iid || !workspaceId) return;
    setWsManageError(null);
    try {
      const res = await authFetch(
        `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/connectors/${iid}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ label: wsEditLabel.trim() || undefined, sensitivity: wsEditSensitivity }),
        },
      );
      if (!res.ok) throw new Error();
      const data = (await res.json().catch(() => ({}))) as {
        instance?: { label?: string | null; sensitivity?: SensitivityTier };
      };
      const nextLabel = data.instance?.label ?? undefined;
      const nextSensitivity = data.instance?.sensitivity ?? wsEditSensitivity;
      mutateConnectors((prev) => prev.map((x) => (isSameRow(x, c) ? { ...x, label: nextLabel ?? x.label } : x)));
      setWsOwnedSensitivity((prev) => ({ ...prev, [iid]: nextSensitivity }));
      setWsEditingId(null);
    } catch {
      setWsManageError(tc.wsManageError);
    }
  }

  // Set the shared workspace policy for one tool (PUT). Optimistic; reverts by
  // reloading on failure. Writes the WORKSPACE policy, not the per-user one.
  async function handleWsToolPolicy(instanceId: string, toolName: string, policy: ToolPolicy, classification?: string) {
    setWsToolPolicies((prev) => {
      const entry = prev[instanceId] ?? { policies: {}, tools: [], loading: false, error: false };
      return { ...prev, [instanceId]: { ...entry, policies: { ...entry.policies, [toolName]: policy } } };
    });
    try {
      const res = await authFetch(
        `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/connectors/${instanceId}/tools/${encodeURIComponent(toolName)}/policy`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(classification ? { policy, classification } : { policy }),
        },
      );
      if (!res.ok) throw new Error();
    } catch {
      loadWsToolPolicies(instanceId);
    }
  }

  // Returns true on success so callers (e.g. the post-connect nudge) can
  // clear their own UI only when the grant actually landed.
  async function handleExpose(connectorInstanceId: string): Promise<boolean> {
    if (!active) return false;
    setExposeError(null);
    try {
      const res = await authFetch(
        `${API_URL}/api/connector-instances/${connectorInstanceId}/grants`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            targetType: "workspace",
            targetId: active.id,
          }),
        },
      );
      if (!res.ok) throw new Error();
      fetchGrants();
      return true;
    } catch {
      setExposeError(connectorInstanceId);
      return false;
    }
  }

  async function handleRevokeExpose(connectorInstanceId: string) {
    const grantId = exposedGrants[connectorInstanceId];
    if (!grantId) return;
    setExposeError(null);
    try {
      const res = await authFetch(
        `${API_URL}/api/connector-instances/${connectorInstanceId}/grants/${grantId}`,
        { method: "DELETE" },
      );
      if (!res.ok) throw new Error();
      fetchGrants();
    } catch {
      setExposeError(connectorInstanceId);
    }
  }

  // ── Master-detail selection resolution ───────────────────────
  //
  // The rail groups rows by sharing state (docs/architecture/integrations/
  // mcp.md → "Unified connectors — the master-detail Studio surface"). The
  // stored `selected` key resolves against the rail order: rowId first, then
  // bare provider slug (the OAuth `?connected=` return arms selection by slug
  // before the refetched row carries its instance UUID); null / stale keys
  // fall back to the first rail row.
  const grouped = groupConnectors(connectors, {
    exposedGrants,
    builtinIds: BUILTIN_PRIMITIVE_CONNECTOR_IDS,
  });
  const availableCuration = curateAvailableConnectors(grouped.available);
  // A direct link such as Telegram's `?connect=shopify` may target a row that
  // is normally directory-only. Surface that one row while it is selected so
  // its detail/connect form remains reachable; this does not change the
  // ordinary four-item default.
  const selectedHiddenAvailable = availableCuration.hidden.find(
    (connector) =>
      rowId(connector) === selected || connector.id === selected,
  );
  const visibleAvailable = selectedHiddenAvailable
    ? [...availableCuration.featured, selectedHiddenAvailable]
    : availableCuration.featured;
  const hiddenAvailable = selectedHiddenAvailable
    ? availableCuration.hidden.filter(
        (connector) => connector !== selectedHiddenAvailable,
      )
    : availableCuration.hidden;
  // Workspace-active groups render first (exposed + workspace-shared rows are
  // what the workspace's assistants actually run on); Personal — connected to
  // the member but not enabled in this workspace — sits below them.
  const railGroups = [
    { id: "shared", label: tc.groupShared, rows: grouped.shared },
    { id: "workspace", label: tc.groupWorkspaceShared, rows: grouped.workspace },
    { id: "personal", label: tc.groupPersonal, rows: grouped.personal },
    { id: "available", label: tc.groupAvailable, rows: visibleAvailable },
    { id: "builtin", label: tc.groupBuiltin, rows: grouped.builtin },
  ].filter(
    (group) =>
      group.rows.length > 0 ||
      (group.id === "available" && hiddenAvailable.length > 0),
  );
  const railOrder = railGroups.flatMap((g) => g.rows);
  const sel =
    railOrder.find((c) => rowId(c) === selected) ??
    railOrder.find((c) => c.id === selected) ??
    railOrder[0] ??
    null;
  const selKey = sel ? rowId(sel) : null;

  // Per-selection side effects (once per resolved row): reset the tab, load
  // the tool list, seed the custom-connector edit form — what the accordion's
  // expand handler used to do, now also covering the auto-selected first row.
  const seededSelRef = useRef<string | null>(null);
  useEffect(() => {
    if (!sel || seededSelRef.current === selKey) return;
    seededSelRef.current = selKey;
    setExpandTab("tools");
    setRenamingId(null);
    // Workspace-owned connector — reset its inline forms and load the shared
    // per-tool policy for the newly selected instance.
    setWsEditingId(null);
    setWsReconnectId(null);
    setWsReconnectSecret("");
    setWsManageError(null);
    const workspaceOwned = sel.readonly && sel.source === "team_native" && Boolean(sel.connectorInstanceId);
    if (workspaceOwned && sel.connectorInstanceId) {
      loadWsToolPolicies(sel.connectorInstanceId);
    }
    const toolKey = sel.id === "cli" ? sel.connectorInstanceId : sel.id;
    if (!workspaceOwned && !sel.msGraphChatOnly && (sel.connected || isBuiltinPrimitive(sel)) && toolKey && !toolsMap[toolKey]) {
      loadTools(sel.id, sel.id === "cli" ? sel.connectorInstanceId : undefined);
    }
    if (sel.custom) {
      setEditName(sel.name); setEditUrl(sel.url ?? "");
      setEditAuthType(sel.authType ?? "none");
      setEditOauthId(""); setEditOauthSecret("");
      setEditCloudflareId(""); setEditCloudflareSecret("");
      setEditBearerToken("");
      setEditHeaderName(sel.authHeaderName ?? ""); setEditHeaderValue("");
      setEditAuthError(null);
    }
    // `sel`/`toolsMap` identities churn with fetches; the ref guards one-shot
    // seeding per selection key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selKey]);

  function resetAddForm() {
    setShowAddForm(false); setNewName(""); setNewUrl("");
    setNewAuthType("none"); setNewOauthId(""); setNewOauthSecret("");
    setNewCloudflareId(""); setNewCloudflareSecret("");
    setNewBearerToken(""); setNewHeaderName(""); setNewHeaderValue("");
    setAddAuthError(null); setShowAdvanced(false);
  }

  // Cold entry only (nothing cached for this workspace + viewer): the same
  // rail skeleton the route's `loading.tsx` draws, so the frame does not
  // change shape when the rows land. A revisit never reaches this branch -
  // the cached rows paint and revalidate behind the paint (N4 / N5).
  if (loading) {
    return <RailSurfaceSkeleton chrome={false} />;
  }

  return (
    <div className="space-y-5">
      <ShopifySetupResume/>
      <StudioTopbarActions>
        <AddConnectorMenu
          label={tc.addConnector}
          browseLabel={tc.browseDirectory}
          customLabel={tc.addCustomConnector}
          onBrowseDirectory={() => setShowBrowse(true)}
          onAddCustom={() => setShowAddForm(true)}
        />
      </StudioTopbarActions>

      {/* Custom MCP server form — opened from the Add menu. */}
      {showAddForm && (
        <div className="border border-primary/30 rounded-xl px-5 py-4 space-y-4">
          <div className="text-sm font-medium">{tc.addCustomConnector}</div>
          <p className="text-xs text-muted-foreground">{tc.remoteMcpDesc}</p>
          <input
            type="text" placeholder={tc.namePlaceholder} value={newName}
            onChange={(e) => setNewName(e.target.value)}
            className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-primary/30"
          />
          <input
            type="url" placeholder={tc.remoteUrlPlaceholder} value={newUrl}
            onChange={(e) => setNewUrl(e.target.value)}
            className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-primary/30"
          />
          <button
            type="button" onClick={() => setShowAdvanced(!showAdvanced)}
            className="flex items-center gap-2 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors min-h-11 sm:min-h-0"
          >
            <ChevronIcon open={showAdvanced} />
            {tc.advancedSettings}
          </button>
          <div className={`grid transition-[grid-template-rows] duration-200 ease-out ${showAdvanced ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}>
            <div className="overflow-hidden">
              <ConnectorAuthSection
                fieldClass="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-primary/30"
                authType={newAuthType} onAuthType={setNewAuthType}
                oauthId={newOauthId} onOauthId={setNewOauthId}
                oauthSecret={newOauthSecret} onOauthSecret={setNewOauthSecret}
                cloudflareId={newCloudflareId} onCloudflareId={setNewCloudflareId}
                cloudflareSecret={newCloudflareSecret} onCloudflareSecret={setNewCloudflareSecret}
                bearerToken={newBearerToken} onBearerToken={setNewBearerToken}
                headerName={newHeaderName} onHeaderName={setNewHeaderName}
                headerValue={newHeaderValue} onHeaderValue={setNewHeaderValue}
                editing={false}
                error={addAuthError}
              />
            </div>
          </div>
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            {tc.trustWarning}
          </p>
          <div className="flex items-center gap-2 justify-end">
            <button onClick={resetAddForm} className="text-xs font-medium border border-border px-4 py-1.5 rounded-lg text-muted-foreground hover:bg-muted transition-colors min-h-11 sm:min-h-0">
              {tc.cancel}
            </button>
            <button onClick={handleAddCustom} disabled={!newName.trim() || !newUrl.trim()}
              className="text-xs font-medium bg-action text-action-foreground px-4 py-1.5 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0">
              {tc.add}
            </button>
          </div>
        </div>
      )}

      <BrowseDirectory
        open={showBrowse}
        onClose={() => setShowBrowse(false)}
        onConnectorAdded={() => fetchConnectors()}
        // Resolve the real row first: a synthetic `{ id }` carries no instance
        // UUID, so its form key becomes stale when Directory Add refetches.
        onConnectorConnect={(entry, opts) => {
          const connector = resolveDirectoryConnectRow(connectors, entry.id) as Connector;
          revealConnectForm(rowId(connector));
          // PAT creation has its own label/token draft; OAuth and CLI keep
          // their connect options, including workspace-app selection.
          if (opts?.addAnother && isPatConnector(connector.id)) {
            void handleAddAnother(connector);
            return;
          }
          void handleConnect(connector, {
            ...opts,
            // Hosted customers configure the workspace app, not this
            // deployment's fallback identity.
            preferWorkspaceApp: entry.id === "msgraph" && !opts?.chatOnly,
          });
        }}
        onConfigureApp={(entry) => {
          const connector = resolveDirectoryConnectRow(connectors, entry.id) as Connector;
          void openMsGraphAppEditor(connector);
        }}
      />

      {gdriveError && (
        <div className="flex items-start justify-between gap-3 text-[12px] bg-destructive/10 border border-destructive/30 rounded-lg px-3 py-2 text-destructive">
          <div className="min-w-0">{gdriveError}</div>
          <button
            onClick={() => setGdriveError(null)}
            className="text-[11px] opacity-60 hover:opacity-100 shrink-0 min-h-11 sm:min-h-0 px-2"
          >
            {tc.dismiss}
          </button>
        </div>
      )}

      {/* ── Master-detail: grouped rail + selected connector panel ──
          Below `md` the two are one pane at a time (`detailOpen`): the rail
          yields to the detail once a row is tapped, and Back returns. */}
      <div className="flex flex-col gap-6 md:flex-row">
        {/* Rail — active rows plus the curated Available shortlist. */}
        <aside
          className={cn(
            "w-full md:w-64 shrink-0 self-start",
            detailOpen && "max-md:hidden",
          )}
        >
          <nav aria-label={tc.railAriaLabel} className="flex flex-col gap-3">
            {railGroups.map((g) => (
              <div key={g.id}>
                <div className="flex items-center gap-1.5 px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {g.label}
                  <span className="font-normal text-muted-foreground/50">
                    {g.rows.length}
                  </span>
                </div>
                <ul className="flex flex-col gap-0.5">
                  {g.rows.map((c) => {
                    const rid = rowId(c);
                    const isSel = selKey === rid;
                    return (
                      <li key={rid}>
                        <button
                          type="button"
                          onClick={() => {
                            setSelected(rid);
                            setDetailOpen(true);
                          }}
                          aria-current={isSel ? "true" : undefined}
                          className={cn(
                            "flex w-full items-center gap-2.5 rounded-md px-2 py-2.5 sm:py-1.5 text-left text-sm transition-colors",
                            isSel
                              ? "bg-muted font-medium text-foreground"
                              : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                          )}
                        >
                          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-muted">
                            <ConnectorIcon connectorId={c.id} iconUrl={c.icon_url} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">{c.label ?? c.name}</span>
                            {c.connected && c.connectedEmail && (
                              <span className="block truncate text-[11px] font-normal text-muted-foreground">
                                {c.connectedEmail}
                              </span>
                            )}
                          </span>
                          {/* Built-ins skip the connected dot — always-on,
                              so the connected/available signal is noise. */}
                          {c.connected && !isBuiltinPrimitive(c) && (
                            <ConnectorHealthStatus connector={c} compact />
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
                {g.id === "available" && hiddenAvailable.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowBrowse(true)}
                    className="mt-1 flex w-full items-center gap-2 rounded-md border border-dashed border-border px-2 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:bg-muted/60 hover:text-foreground min-h-11 sm:min-h-0"
                  >
                    <span
                      aria-hidden
                      className="grid h-7 w-7 shrink-0 grid-cols-2 gap-0.5 rounded-md bg-muted p-1.5"
                    >
                      <span className="rounded-[1px] bg-current opacity-70" />
                      <span className="rounded-[1px] bg-current opacity-45" />
                      <span className="rounded-[1px] bg-current opacity-45" />
                      <span className="rounded-[1px] bg-current opacity-70" />
                    </span>
                    <span>
                      {tc.browseOtherConnectors.replace(
                        "{count}",
                        String(hiddenAvailable.length),
                      )}
                    </span>
                  </button>
                )}
              </div>
            ))}
          </nav>
        </aside>

        {/* Detail — the selected connector's management panel. On a phone it
            is the second screen, with a Back row above the header (M1). */}
        <div
          ref={detailRef}
          className={cn("min-w-0 flex-1", !detailOpen && "max-md:hidden")}
        >
          <div className="mb-3 md:hidden">
            <BackButton
              label={tc.backToList}
              onClick={() => setDetailOpen(false)}
              className="min-h-8 max-sm:min-h-11"
            />
          </div>
          {!sel ? (
            <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
              {tc.selectPrompt}
            </div>
          ) : (() => {
            const rid = rowId(sel);
            // Workspace-OWNED connector (scope='workspace', source==='team_native')
            // — full management for any member cleared for it: Reconnect (PAT
            // rotation), Edit label/sensitivity, Delete, and a shared per-tool
            // allow/ask/block the team assistant enforces. Replaces the former
            // read-only panel. [COMP:web/workspace-connector-manage]
            if (sel.readonly && sel.source === "team_native" && sel.connectorInstanceId) {
              const iid = sel.connectorInstanceId;
              // OAuth connectors sign in through the provider, so a pasted
              // secret can't reconnect them (they need an OAuth round-trip); the
              // credentials-rotation form is shown only for PAT-style connectors.
              const isOauth = !!sel.oauthRequired;
              const sensitivity = wsOwnedSensitivity[iid] ?? "internal";
              const polEntry = wsToolPolicies[iid];
              const policyMap = polEntry?.policies ?? {};
              // Built-ins use the registry; a custom workspace-owned MCP is
              // live-discovered by the clearance-gated policy endpoint with the
              // credential that survived its transfer.
              const catalog = polEntry?.tools.length
                ? polEntry.tools
                : (OFFICIAL_CONNECTOR_TOOLS[sel.id] ?? []);
              const extraTools = Object.keys(policyMap)
                .filter((name) => !catalog.some((tool) => tool.name === name))
                .map((name) => ({ name, description: "", classification: "unknown" as const }));
              const toolItems = [
                ...catalog.map((tool) => ({ name: tool.name, description: tool.description, classification: tool.classification })),
                ...extraTools,
              ].map((tool) => ({ ...tool, currentPolicy: (policyMap[tool.name] ?? "ask") as ToolPolicy }));
              return (
                <div key={rid} className="space-y-4">
                  {/* Header — identity + status. */}
                  <div className="flex items-start gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted">
                      <ConnectorIcon connectorId={sel.id} iconUrl={sel.icon_url} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h2 className="truncate text-[15px] font-semibold tracking-tight">
                          {sel.label ?? sel.name}
                        </h2>
                        {/* Visibility tier — surfaced on the header, not only
                            inside the Edit form, so an admin can tell at a
                            glance why a member reports "I can't see this". */}
                        <SensitivityBadge tier={sensitivity} size="xs" />
                        <ConnectorDepartmentBadge workspaceId={workspaceId} instanceId={iid} />
                      </div>
                      <p className="text-[12px] text-muted-foreground">
                        {tc.workspaceSharedTeamNative}
                      </p>
                    </div>
                    {sel.connected && (
                      <ConnectorHealthStatus connector={sel} />
                    )}
                  </div>

                  <div className="rounded-lg border border-border bg-muted/30 px-4 py-3 text-[12px] leading-relaxed text-muted-foreground">
                    {tc.workspaceOwnedNote}
                    {sensitivity === "confidential" && (
                      <p className="mt-1">{tc.confidentialVisibilityNote}</p>
                    )}
                  </div>

                  {sel.custom && <AttendedSourceSetup instanceId={iid} onCredentialsSaved={fetchConnectors} />}

                  {wsManageError && (
                    <div className="text-[11px] text-destructive bg-destructive/10 border border-destructive/30 rounded-lg px-3 py-2">
                      {wsManageError}
                    </div>
                  )}

                  {/* Actions — Reconnect (PAT), Edit details, Remove. The
                      company mailbox (imap) is excluded from the single-secret
                      form: its credential is a typed email+password+hosts
                      blob, and posting a bare clientSecret would corrupt it.
                      Rotation goes through the imap connect form instead
                      (same address reconnects the team mailbox in place). */}
                  <div className="flex flex-wrap items-center gap-2">
                    {!isOauth && !sel.custom && sel.id !== "imap" && (
                      <button
                        type="button"
                        onClick={() => {
                          setWsReconnectId(wsReconnectId === iid ? null : iid);
                          setWsReconnectSecret("");
                          setWsManageError(null);
                        }}
                        className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:text-foreground hover:border-primary/30 transition-colors min-h-11 sm:min-h-0"
                      >
                        {tc.reconnectBtn}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setWsEditingId(wsEditingId === iid ? null : iid);
                        setWsEditLabel(sel.label ?? "");
                        setWsEditSensitivity(sensitivity);
                        setWsManageError(null);
                      }}
                      className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:text-foreground hover:border-primary/30 transition-colors min-h-11 sm:min-h-0"
                    >
                      {tc.editDetailsBtn}
                    </button>
                    {/* Provider configuration survives the Transfer. The
                        registration this edits belongs to the WORKSPACE, so
                        handing the instance to the workspace must not be what
                        takes the editor away. Same renderer the owner panel
                        uses - see the note beside its definition. */}
                    {msGraphConfigButton(sel, rid)}
                    {sel.id === "local" && sel.connected && (
                      <button
                        type="button"
                        onClick={() => void handleSyncLocal(sel)}
                        disabled={connecting === rid}
                        className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:text-foreground hover:border-primary/30 transition-colors disabled:opacity-50 min-h-11 sm:min-h-0"
                      >
                        {connecting === rid ? tc.local.syncingBtn : tc.local.syncBtn}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleRemoveWorkspaceConnector(sel)}
                      className="text-xs font-medium text-destructive/60 hover:text-destructive transition-colors px-2 py-1 min-h-11 sm:min-h-0"
                    >
                      {connectorRemovalConfirmationModel(sel).action === "disconnect"
                        ? tc.disconnectBtn
                        : tc.removeBtn}
                    </button>
                  </div>
                  {sel.id === "local" && localDirNotice && (
                    <p className="text-xs text-muted-foreground">{localDirNotice}</p>
                  )}

                  {msGraphConfigForm(sel, rid)}

                  {/* Settings — the same body the owner panel renders behind
                      its Settings tab. Transfer changes who owns the
                      connector, not whether it can be configured. Reads and
                      writes route through `configTarget`, which sends a
                      workspace-owned row to the instance-scoped config pair. */}
                  {sel.connectorInstanceId && (
                    <div className="space-y-2">
                      <button
                        type="button"
                        onClick={() => {
                          const opening = wsSettingsId !== iid;
                          setWsSettingsId(opening ? iid : null);
                          if (!opening) return;
                          if (sel.id === "cli") void loadCliConfig(iid);
                          else {
                            const cfg = configTarget(sel);
                            if (!configMap[cfg.key]) void loadConfig(cfg);
                          }
                        }}
                        className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:text-foreground hover:border-primary/30 transition-colors min-h-11 sm:min-h-0"
                      >
                        {tc.tabSettings}
                      </button>
                      {wsSettingsId === iid && connectorSettingsBody(sel, rid)}
                    </div>
                  )}

                  {isOauth && (
                    <div className="space-y-2">
                      <p className="text-[11px] text-muted-foreground">{tc.wsReconnectOauthNote}</p>
                      <button
                        onClick={() => handleWsOauthReconnect(sel)}
                        disabled={connecting === rid}
                        className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-foreground hover:bg-muted transition-colors disabled:opacity-50 min-h-11 sm:min-h-0"
                      >
                        {connecting === rid ? tc.connectingBtn : tc.reconnectBtn}
                      </button>
                    </div>
                  )}

                  {/* Reconnect form — rotate the PAT / secret for the whole team. */}
                  {wsReconnectId === iid && !isOauth && sel.id !== "imap" && (
                    <div className="space-y-2">
                      <p className="text-xs text-muted-foreground">{tc.wsReconnectDesc}</p>
                      <input
                        type="password"
                        placeholder={tc.wsReconnectSecretPlaceholder}
                        value={wsReconnectSecret}
                        onChange={(e) => setWsReconnectSecret(e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Enter") handleWsReconnect(sel); }}
                        className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                        autoFocus={!isPhoneViewport()}
                      />
                      <div className="flex gap-2">
                        <button
                          onClick={() => { setWsReconnectId(null); setWsReconnectSecret(""); }}
                          className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:bg-muted transition-colors min-h-11 sm:min-h-0"
                        >
                          {tc.cancel}
                        </button>
                        <button
                          onClick={() => handleWsReconnect(sel)}
                          disabled={!wsReconnectSecret.trim() || connecting === rid}
                          className="text-xs font-medium bg-action text-action-foreground px-3 py-1 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
                        >
                          {connecting === rid ? tc.savingBtn : tc.saveBtn}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Edit details — label + sensitivity (PATCH). */}
                  {wsEditingId === iid && (
                    <div className="space-y-3 rounded-lg border border-border px-4 py-3">
                      <div className="text-[13px] font-medium">{tc.editDetailsTitle}</div>
                      <div className="space-y-1">
                        <label className="text-[11px] font-medium text-muted-foreground">{tc.editLabelLabel}</label>
                        <input
                          type="text"
                          placeholder={tc.nicknamePlaceholder}
                          value={wsEditLabel}
                          onChange={(e) => setWsEditLabel(e.target.value)}
                          className="w-full text-[16px] md:text-sm bg-background border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-[11px] font-medium text-muted-foreground">{tc.editSensitivityLabel}</label>
                        <Select items={[{ value: "public", label: tc.sensitivityPublic }, { value: "internal", label: tc.sensitivityInternal }, { value: "confidential", label: tc.sensitivityConfidential }]} value={wsEditSensitivity} onValueChange={(v) => { if (v) setWsEditSensitivity(v as SensitivityTier); }}>
                          <SelectTrigger size="sm" className="text-[16px] md:text-sm">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="public">{tc.sensitivityPublic}</SelectItem>
                            <SelectItem value="internal">{tc.sensitivityInternal}</SelectItem>
                            <SelectItem value="confidential">{tc.sensitivityConfidential}</SelectItem>
                          </SelectContent>
                        </Select>
                        <p className="text-[11px] text-muted-foreground">{tc.sensitivityHint}</p>
                      </div>
                      <div className="flex justify-end gap-2">
                        <button
                          onClick={() => setWsEditingId(null)}
                          className="text-xs font-medium border border-border px-4 py-1.5 rounded-lg text-muted-foreground hover:bg-muted transition-colors min-h-11 sm:min-h-0"
                        >
                          {tc.cancel}
                        </button>
                        <button
                          onClick={() => handleWsSaveDetails(sel)}
                          className="text-xs font-medium bg-action text-action-foreground px-4 py-1.5 rounded-lg hover:bg-action/90 transition-colors min-h-11 sm:min-h-0"
                        >
                          {tc.saveBtn}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Company mailbox — archive sync status + backfill consent,
                      the same panel as the personal card. The /imap/* status
                      routes resolve workspace-owned instances for cleared
                      members, so a transferred mailbox keeps its archive
                      controls. */}
                  {sel.id === "imap" && sel.connected && (
                    <>
                      <ImapSyncPanel instanceId={iid} />
                      <p className="text-[11px] text-muted-foreground">{tc.wsImapRotateNote}</p>
                    </>
                  )}

                  {/* Shared per-tool allow/ask/block — the WORKSPACE policy the
                      team assistant enforces (not the per-user one). */}
                  {!sel.msGraphChatOnly && !STORAGE_CONNECTOR_IDS.has(sel.id) && (
                    <div className="space-y-2">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                        {tc.wsToolPolicyTitle}
                      </div>
                      <p className="text-[11px] text-muted-foreground">{tc.wsToolPolicyDesc}</p>
                      {polEntry?.error ? (
                        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive">
                          <p>{tc.wsToolLoadError}</p>
                          <button
                            type="button"
                            onClick={() => loadWsToolPolicies(iid)}
                            className="mt-2 min-h-11 rounded-lg border border-destructive/30 px-3 py-1 font-medium hover:bg-destructive/10 sm:min-h-0"
                          >
                            {tc.wsToolRetry}
                          </button>
                        </div>
                      ) : (
                        <ConnectorToolList
                          connectorId={sel.id}
                          loading={polEntry?.loading}
                          tools={toolItems}
                          onPolicyChange={(toolName, policy) =>
                            handleWsToolPolicy(
                              iid,
                              toolName,
                              policy,
                              catalog.find((tool) => tool.name === toolName)?.classification,
                            )
                          }
                        />
                      )}
                    </div>
                  )}
                </div>
              );
            }

            // Read-only workspace-shared connector — a teammate's granted
            // personal instance the member can use but not manage. A
            // self-contained panel: identity + attribution + status, no
            // connect / rename / remove / share affordances and no credentials.
            if (sel.readonly) {
              return (
                <div key={rid} className="space-y-4">
                  <div className="flex items-start gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted">
                      <ConnectorIcon connectorId={sel.id} iconUrl={sel.icon_url} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h2 className="truncate text-[15px] font-semibold tracking-tight">
                          {sel.label ?? sel.name}
                        </h2>
                        {sel.connectorInstanceId && (
                          <ConnectorDepartmentBadge workspaceId={workspaceId} instanceId={sel.connectorInstanceId} />
                        )}
                      </div>
                      <p className="text-[12px] text-muted-foreground">
                        {sel.sharedBy
                          ? tc.workspaceSharedByMember.replace("{name}", sel.sharedBy)
                          : tc.workspaceSharedByTeammate}
                      </p>
                    </div>
                    {sel.connected && (
                      <ConnectorHealthStatus connector={sel} />
                    )}
                  </div>
                  <div className="rounded-lg border border-border bg-muted/30 px-4 py-3 text-[12px] leading-relaxed text-muted-foreground">
                    {tc.workspaceSharedReadonlyNote}
                  </div>
                </div>
              );
            }
            const transport = getTransportLabel(sel.url);
            const instanceId = sel.connectorInstanceId;
            // Built-in primitive — always-on pill, no connect/disconnect/
            // remove/share affordances, tool list always visible.
            const builtin = isBuiltinPrimitive(sel);
            // Personal connection in a workspace: connected, owned by me, not
            // exposed (no connector_grant). Transferred rows never reach this
            // panel (they render through the workspace-owned branch above).
            const personalOnly =
              !builtin && sel.connected && !!instanceId && !!active && !exposedGrants[instanceId];
            // The header title is the instance nickname (defaults to the
            // provider name); when nicknamed, the provider name drops to a
            // muted badge so the account's identity stays readable.
            const hasNickname = !!sel.label && sel.label !== sel.name;
            // Built-in/directory instances rename in place via the pencil
            // next to the title; custom connectors edit their name in the
            // Settings tab instead. Built-in primitives have no accounts to
            // tell apart, so no nickname either.
            const canRename = !!sel.connectorInstanceId && !sel.custom && !builtin;
            const isRenaming = canRename && renamingId === sel.connectorInstanceId;
            const renameIconBtnCls =
              "inline-flex size-9 sm:size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40";
            const subtitle =
              sel.connected && sel.connectedEmail
                ? sel.connectedEmail
                : sel.custom && sel.url
                  ? sel.url
                  : undefined;
            return (
              <div key={rid} className="space-y-4">
                {/* Header — icon, name + badges, account line, status pill. */}
                <div className="flex items-start gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted">
                    <ConnectorIcon connectorId={sel.id} iconUrl={sel.icon_url} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isRenaming ? (
                        /* In-place rename — the input sits where the title
                           was. Enter saves, Escape cancels; the check / x
                           icons mirror those keys. */
                        <>
                          <input
                            type="text"
                            value={renameLabel}
                            onChange={(e) => setRenameLabel(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") handleRename(sel);
                              if (e.key === "Escape") setRenamingId(null);
                            }}
                            placeholder={tc.nicknamePlaceholder}
                            /* In-place title field: the slide-in underline is
                               the focus affordance, so opt out of the global
                               :focus-visible ring (`focus-visible:shadow-none`
                               — `outline-none` alone never silences it; see
                               globals.css → ":focus-visible"). */
                            className="w-56 max-w-full bg-transparent text-[16px] md:text-[15px] font-semibold tracking-tight border-b border-border focus:border-primary focus:outline-none focus-visible:shadow-none"
                            autoFocus={!isPhoneViewport()}
                          />
                          <button
                            type="button"
                            onClick={() => handleRename(sel)}
                            disabled={!renameLabel.trim()}
                            aria-label={tc.saveBtn}
                            title={tc.saveBtn}
                            className={renameIconBtnCls}
                          >
                            <Check className="size-3.5" aria-hidden />
                          </button>
                          <button
                            type="button"
                            onClick={() => setRenamingId(null)}
                            aria-label={tc.cancel}
                            title={tc.cancel}
                            className={renameIconBtnCls}
                          >
                            <X className="size-3.5" aria-hidden />
                          </button>
                        </>
                      ) : (
                        <>
                          <h2 className="truncate text-[15px] font-semibold tracking-tight">
                            {sel.label ?? sel.name}
                          </h2>
                          {canRename && (
                            <button
                              type="button"
                              onClick={() => {
                                setRenamingId(sel.connectorInstanceId!);
                                setRenameLabel(sel.label ?? sel.name);
                              }}
                              aria-label={tc.renameAccount}
                              title={tc.renameAccount}
                              className={renameIconBtnCls}
                            >
                              <Pencil className="size-3.5" aria-hidden />
                            </button>
                          )}
                        </>
                      )}
                      {hasNickname && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground/80">
                          {sel.name}
                        </span>
                      )}
                      {sel.custom && transport && (
                        <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-primary">
                          {transport}
                        </span>
                      )}
                      {/* Department = audience; only meaningful once the
                          connector is exposed to this workspace. Keyed by the
                          grant so a re-expose reloads it. */}
                      {!builtin && instanceId && exposedGrants[instanceId] && (
                        <ConnectorDepartmentBadge
                          key={exposedGrants[instanceId]}
                          workspaceId={workspaceId}
                          instanceId={instanceId}
                        />
                      )}
                    </div>
                    {subtitle ? (
                      <div className="mt-0.5 truncate text-[12px] text-muted-foreground">
                        {subtitle}
                      </div>
                    ) : (() => {
                      const localized = (tc.cardDesc as Record<string, string>)[sel.id];
                      const desc = localized ?? sel.description;
                      return desc ? (
                        <div className="mt-0.5 text-[12px] text-muted-foreground">
                          {desc}
                        </div>
                      ) : null;
                    })()}
                  </div>
                  <ConnectorHealthStatus connector={sel} builtin={builtin} />
                </div>

                {/* Connected rows already show the description as the header
                    subtitle fallback; when an email/url took that slot, keep
                    the description as its own line. */}
                {subtitle && (() => {
                  const localized = (tc.cardDesc as Record<string, string>)[sel.id];
                  const desc = localized ?? sel.description;
                  return desc ? (
                    <p className="text-xs text-muted-foreground">{desc}</p>
                  ) : null;
                })()}

                {/* Connector-health reconnect banner (migration 294): the
                    credentials stopped working (a 401/403 at call time) even
                    though the connector still reads as connected. */}
                {sel.connected && sel.healthStatus === "auth_failed" && (
                  <div className="flex items-start gap-2 text-[11px] bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 text-amber-600 dark:text-amber-400">
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className="shrink-0 mt-0.5">
                      <path d="M8 5v3m0 2.5v.5" strokeLinecap="round" />
                      <circle cx="8" cy="8" r="6.5" />
                    </svg>
                    <div className="min-w-0">
                      <div className="font-medium">{tc.healthReconnectTitle}</div>
                      <div className="mt-0.5 opacity-80">{tc.healthReconnectDesc}</div>
                      <button
                        onClick={() => handleConnect(sel)}
                        disabled={connecting === rid}
                        className="mt-1 text-[11px] font-medium underline underline-offset-2 hover:opacity-80 disabled:opacity-50"
                      >
                        {connecting === rid ? tc.connectingBtn : tc.reconnectBtn}
                      </button>
                    </div>
                  </div>
                )}

                {/* Connector-health DEGRADED banner (migration 425): the
                    credential is valid and the tools still work - the connector
                    is failing to do its job (e.g. mailbox sync erroring). It
                    deliberately offers NO reconnect button, because
                    reconnecting is not the remedy and pointing the user at it
                    wastes their time on a password that is fine. */}
                {sel.connected && sel.healthStatus === "degraded" && (
                  <div className="flex items-start gap-2 text-[11px] bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 text-amber-600 dark:text-amber-400">
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className="shrink-0 mt-0.5">
                      <path d="M8 5v3m0 2.5v.5" strokeLinecap="round" />
                      <circle cx="8" cy="8" r="6.5" />
                    </svg>
                    <div className="min-w-0">
                      <div className="font-medium">{tc.healthDegradedTitle}</div>
                      <div className="mt-0.5 opacity-80">{tc.healthDegradedDesc}</div>
                    </div>
                  </div>
                )}

                {/* Scope-migration reconnect banner. */}
                {sel.connected &&
                  CURRENT_SCOPE_VERSION[sel.id] !== undefined &&
                  (sel.scopeVersion ?? 0) < CURRENT_SCOPE_VERSION[sel.id] && (
                    <div className="flex items-start gap-2 text-[11px] bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 text-amber-600 dark:text-amber-400">
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className="shrink-0 mt-0.5">
                        <path d="M8 5v3m0 2.5v.5" strokeLinecap="round" />
                        <circle cx="8" cy="8" r="6.5" />
                      </svg>
                      <div className="min-w-0">
                        <div className="font-medium">{tc.reconnectScopeTitle}</div>
                        <div className="mt-0.5 opacity-80">
                          {tc.reconnectScopeDesc}
                        </div>
                      </div>
                    </div>
                  )}

                {/* Connect / Add another / Remove-or-Disconnect / Drive picker.
                    Hidden for built-in primitives — there is no connection
                    state to manage. */}
                {!builtin && (
                <div className="flex flex-wrap items-center gap-2">
                  {/* Connect — only when this instance isn't connected. There is
                      no generic off switch: ordinary connections use Remove,
                      while storage bindings use their lifecycle-aware
                      Disconnect action. Built-ins fall back to a connect
                      placeholder after their last instance is removed. */}
                  {!sel.connected && (
                    <button
                      onClick={() => handleConnect(sel)}
                      disabled={connecting === rid}
                      className="text-xs font-medium bg-action text-action-foreground px-3 py-1 rounded-lg hover:bg-action/90 transition-colors disabled:opacity-50 min-h-11 sm:min-h-0"
                    >
                      {connecting === rid ? tc.connectingBtn : tc.connectBtn}
                    </button>
                  )}
                  {/* Connect another account — for multi-instance providers that
                      already have a connected primary. Shown once, on the primary row. */}
                  {/* Workspace Entra credentials outlive connector instances,
                      so their editor must remain reachable independently of the
                      Connect/Remove/Transfer lifecycle — which is why this is a
                      shared renderer the workspace-owned panel calls too. */}
                  {msGraphConfigButton(sel, rid)}
                  {sel.id === "msgraph" && !sel.readonly && !sel.connected && (
                    <button type="button" onClick={() => void handleConnect(sel, { chatOnly: true })}
                      disabled={connecting === rid} className="min-h-11 md:min-h-8 rounded-lg border border-border px-3 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50">
                      {tc.msgraph.archiveConnect}
                    </button>
                  )}
                  {sel.connected && sel.addable && sel.isPrimary && (
                    <button
                      onClick={() => handleAddAnother(sel)}
                      className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:text-foreground hover:border-primary/30 transition-colors min-h-11 sm:min-h-0"
                    >
                      {tc.addAnother}
                    </button>
                  )}
                  {sel.id === "local" && sel.connected && (
                    <button
                      onClick={() => void handleSyncLocal(sel)}
                      disabled={connecting === rid}
                      className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:text-foreground hover:border-primary/30 transition-colors disabled:opacity-50 min-h-11 sm:min-h-0"
                    >
                      {connecting === rid ? tc.local.syncingBtn : tc.local.syncBtn}
                    </button>
                  )}
                  {/* Remove (or Disconnect for storage) on every real instance:
                      custom MCPs, directory connectors, and any credentialed
                      built-in instance including Google OAuth.
                      Deleting the primary promotes the next-oldest instance to the
                      canonical tools; removing the last built-in instance brings
                      its connect placeholder back. A placeholder (no instance) has
                      nothing to remove, so the guard is "has an instance, or is
                      custom". */}
                  {(sel.custom || sel.connectorInstanceId) && (
                    <button
                      onClick={() => sel.custom ? handleRemoveCustom(sel) : handleRemove(sel)}
                      className="text-xs font-medium text-destructive/60 hover:text-destructive transition-colors px-2 py-1 min-h-11 sm:min-h-0"
                    >
                      {connectorRemovalConfirmationModel(sel).action === "disconnect"
                        ? tc.disconnectBtn
                        : tc.removeBtn}
                    </button>
                  )}

                  {/* Quick "Add from Drive" picker — only for gdrive when connected. */}
                  {sel.id === "gdrive" && sel.connected && sel.driveAccessMode !== "full_drive_readonly" && (sel.scopeVersion ?? 0) >= (CURRENT_SCOPE_VERSION.gdrive ?? 0) && (
                    <DrivePicker
                      connectorInstanceId={sel.connectorInstanceId}
                      onPicked={async (picked) => {
                        const res = await authFetch(`${API_URL}/api/connectors/gdrive/authorized-files`, {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ files: picked }),
                        });
                        if (res.ok) setExpandTab("settings");
                      }}
                      onError={(msg) => setGdriveError(msg)}
                    >
                      {({ open, isOpening, disabled, disabledReason }) => (
                        <button
                          onClick={open}
                          disabled={isOpening || disabled}
                          title={disabledReason}
                          className="text-xs font-medium bg-primary/10 text-primary hover:bg-primary/20 px-3 py-1 rounded-lg transition-colors disabled:opacity-40 min-h-11 sm:min-h-0"
                        >
                          {isOpening ? tc.gdrivePanel.opening : tc.addFilesFromDrive}
                        </button>
                      )}
                    </DrivePicker>
                  )}

                </div>
                )}

                {/* Google Drive connection mode: two capability levels, shown
                    before any OAuth redirect so restricted access is never a
                    surprise on Google's consent screen. */}
                {showGDriveConnect === rid && (
                  <div className="space-y-3 rounded-lg border border-border bg-muted/20 px-4 py-3">
                    {gdriveConnectStep === "choice" ? (
                      <>
                        <div>
                          <div className="text-[13px] font-medium">{tc.gdriveConnect.title}</div>
                          <p className="mt-0.5 text-[11px] text-muted-foreground">{tc.gdriveConnect.desc}</p>
                        </div>
                        <div className="grid gap-2 sm:grid-cols-2">
                          <button
                            type="button"
                            onClick={startManagedGDriveConnect}
                            className="rounded-lg border border-border bg-background px-3 py-3 text-left transition-colors hover:border-primary/40 hover:bg-muted/50"
                          >
                            <span className="block text-xs font-semibold text-foreground">{tc.gdriveConnect.managedTitle}</span>
                            <span className="mt-1 block text-[11px] leading-relaxed text-muted-foreground">{tc.gdriveConnect.managedDesc}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => { setGdriveConnectStep("byo"); setGdriveConnectError(null); }}
                            className="rounded-lg border border-border bg-background px-3 py-3 text-left transition-colors hover:border-primary/40 hover:bg-muted/50"
                          >
                            <span className="block text-xs font-semibold text-foreground">{tc.gdriveConnect.byoTitle}</span>
                            <span className="mt-1 block text-[11px] leading-relaxed text-muted-foreground">{tc.gdriveConnect.byoDesc}</span>
                          </button>
                        </div>
                        {gdriveConnectError && <p className="text-xs text-destructive">{gdriveConnectError}</p>}
                        <button
                          type="button"
                          onClick={closeGDriveConnect}
                          className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
                        >
                          {tc.cancel}
                        </button>
                      </>
                    ) : (
                      <>
                        <div>
                          <div className="text-[13px] font-medium">{tc.gdriveConnect.setupTitle}</div>
                          <p className="mt-0.5 text-[11px] text-muted-foreground">{tc.gdriveConnect.setupIntro}</p>
                        </div>
                        <ol className="list-decimal space-y-1.5 pl-5 text-[11px] leading-relaxed text-muted-foreground">
                          <li>
                            {tc.gdriveConnect.stepProject}{" "}
                            <a href="https://console.cloud.google.com/" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">
                              {tc.gdriveConnect.openConsole}
                            </a>
                          </li>
                          <li>{tc.gdriveConnect.stepApis}</li>
                          <li>{tc.gdriveConnect.stepAudience}</li>
                          <li>{tc.gdriveConnect.stepScopes}</li>
                          <li>{tc.gdriveConnect.stepClient}</li>
                          <li>
                            {tc.gdriveConnect.stepRedirect}{" "}
                            <code className="break-all rounded bg-muted px-1 py-0.5 text-foreground">
                              {typeof window === "undefined" ? "" : `${window.location.origin}/api/auth/callback/google-connector`}
                            </code>
                          </li>
                          <li>{tc.gdriveConnect.stepPickerKey}</li>
                          <li>{tc.gdriveConnect.stepPaste}</li>
                        </ol>
                        <div className="rounded-md bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-700 dark:text-amber-300">
                          {tc.gdriveConnect.internalNote}
                        </div>
                        <input
                          type="text"
                          placeholder={tc.gdriveConnect.clientIdPlaceholder}
                          value={gdriveAppId}
                          onChange={(e) => setGdriveAppId(e.target.value)}
                          autoComplete="off"
                          className="w-full rounded-lg border border-border bg-background px-3 py-2 text-[16px] md:text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                        />
                        <input
                          type="password"
                          placeholder={tc.gdriveConnect.clientSecretPlaceholder}
                          value={gdriveAppSecret}
                          onChange={(e) => setGdriveAppSecret(e.target.value)}
                          onKeyDown={(e) => { if (e.key === "Enter") void saveGDriveByoApp(sel); }}
                          autoComplete="off"
                          className="w-full rounded-lg border border-border bg-background px-3 py-2 text-[16px] md:text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                        />
                        <input
                          type="text"
                          inputMode="numeric"
                          placeholder={tc.gdriveConnect.projectNumberPlaceholder}
                          value={gdriveProjectNumber}
                          onChange={(e) => setGdriveProjectNumber(e.target.value)}
                          autoComplete="off"
                          className="w-full rounded-lg border border-border bg-background px-3 py-2 text-[16px] md:text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                        />
                        <input
                          type="password"
                          placeholder={tc.gdriveConnect.pickerApiKeyPlaceholder}
                          value={gdrivePickerApiKey}
                          onChange={(e) => setGdrivePickerApiKey(e.target.value)}
                          onKeyDown={(e) => { if (e.key === "Enter") void saveGDriveByoApp(sel); }}
                          autoComplete="off"
                          className="w-full rounded-lg border border-border bg-background px-3 py-2 text-[16px] md:text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                        />
                        {gdriveConnectError && <p className="text-xs text-destructive">{gdriveConnectError}</p>}
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => { setGdriveConnectStep("choice"); setGdriveConnectError(null); }}
                            className="rounded-lg border border-border px-3 py-1 text-xs font-medium text-muted-foreground hover:bg-muted min-h-11 sm:min-h-0"
                          >
                            {tc.gdriveConnect.backBtn}
                          </button>
                          <button
                            type="button"
                            onClick={() => void saveGDriveByoApp(sel)}
                            disabled={
                              !gdriveAppId.trim() ||
                              !gdriveAppSecret.trim() ||
                              !gdriveProjectNumber.trim() ||
                              !gdrivePickerApiKey.trim() ||
                              connecting === rid
                            }
                            className="rounded-lg bg-action px-3 py-1 text-xs font-medium text-action-foreground hover:bg-action/90 disabled:opacity-50 min-h-11 sm:min-h-0"
                          >
                            {connecting === rid ? tc.gdriveConnect.connectingBtn : tc.gdriveConnect.connectBtn}
                          </button>
                          <button
                            type="button"
                            onClick={closeGDriveConnect}
                            className="px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground min-h-11 sm:min-h-0"
                          >
                            {tc.cancel}
                          </button>
                        </div>
                      </>
                  )}
                </div>
                )}
                {sel.id === "local" && localDirNotice && (
                  <p className="text-xs text-muted-foreground">{localDirNotice}</p>
                )}

                {/* PAT input form (for GitHub and other API key connectors) */}
                {showPatInput === rid && (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">
                      {tc.patHelpPrefix}{" "}
                      <code className="bg-muted px-1 py-0.5 rounded text-[11px]">repo</code>{" "}
                      {tc.patHelpScope}{" "}
                      <a
                        href="https://github.com/settings/tokens/new?scopes=repo,read:user&description=Use Brian"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-primary hover:underline"
                      >
                        {tc.patHelpLink}
                      </a>
                    </p>
                    <input
                      type="password"
                      placeholder={tc.tokenPlaceholderGh}
                      value={patInput}
                      onChange={(e) => setPatInput(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") handleSavePat(sel); }}
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                      autoFocus={!isPhoneViewport()}
                    />
                    <div className="flex gap-2">
                      <button
                        onClick={() => { setShowPatInput(null); setPatInput(""); }}
                        className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:bg-muted transition-colors min-h-11 sm:min-h-0"
                      >
                        {tc.cancel}
                      </button>
                      <button
                        onClick={() => handleSavePat(sel)}
                        disabled={!patInput.trim() || connecting === rid}
                        className="text-xs font-medium bg-action text-action-foreground px-3 py-1 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
                      >
                        {connecting === rid ? tc.savingBtn : tc.saveBtn}
                      </button>
                    </div>
                  </div>
                )}

                {/* Entra app registration - shared with the workspace-owned
                    panel so a transferred connector stays configurable. */}
                {msGraphConfigForm(sel, rid)}
                {sel.id === "msgraph" && !sel.readonly && guestConsent?.rid === rid && (
                  <form className="space-y-2 rounded-lg border border-border p-3" onSubmit={(event) => {
                    event.preventDefault();
                    startMsGraphAuthorize(guestConsent.consent, guestTenant.trim() || undefined);
                  }}>
                    <label className="block text-sm font-medium">
                      {tc.msgraph.tenantPlaceholder}
                      <input type="text" value={guestTenant} onChange={(event) => setGuestTenant(event.target.value.trim())}
                        pattern="[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}"
                        aria-describedby="teams-guest-tenant-help" autoCapitalize="none" spellCheck={false}
                        className="mt-1 block w-full rounded-md border border-border bg-background px-3 py-2 text-[16px] md:text-sm" />
                    </label>
                    <p id="teams-guest-tenant-help" className="text-xs text-muted-foreground">{tc.msgraph.guestTenantHelp}</p>
                    <div className="flex flex-wrap gap-2">
                      <button type="button" className="min-h-11 md:min-h-8 px-3 text-xs" onClick={() => setGuestConsent(null)}>{tc.cancel}</button>
                      <button type="submit" className="min-h-11 md:min-h-8 rounded-md bg-action px-3 text-xs text-action-foreground">{tc.msgraph.continueMicrosoft}</button>
                    </div>
                  </form>
                )}
                {sel.id === "msgraph" && sel.connected && !sel.readonly && sel.connectorInstanceId && (
                  <TeamsArchivePicker key={`${workspaceId}:${sel.connectorInstanceId}`} workspaceId={workspaceId} instanceId={sel.connectorInstanceId}
                    onReconnect={() => void handleConnect(sel, { instanceId: sel.connectorInstanceId })} />
                )}
                {showWordPressForm === rid && (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">{tc.wordpress.formHelp}</p>
                    <input
                      type="url"
                      placeholder={tc.wordpress.siteUrlPlaceholder}
                      value={wordpressSiteUrl}
                      onChange={(event) => { setWordpressSiteUrl(event.target.value); setWordpressError(null); }}
                      autoComplete="url"
                      autoFocus={!isPhoneViewport()}
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <input
                      type="text"
                      placeholder={tc.wordpress.usernamePlaceholder}
                      value={wordpressUsername}
                      onChange={(event) => { setWordpressUsername(event.target.value); setWordpressError(null); }}
                      autoComplete="username"
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <input
                      type="password"
                      placeholder={tc.wordpress.applicationPasswordPlaceholder}
                      value={wordpressApplicationPassword}
                      onChange={(event) => { setWordpressApplicationPassword(event.target.value); setWordpressError(null); }}
                      onKeyDown={(event) => { if (event.key === "Enter") handleSaveWordPress(sel); }}
                      autoComplete="off"
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <button
                      onClick={() => setWordpressShowHelp((visible) => !visible)}
                      className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground transition-colors"
                    >
                      {tc.wordpress.helpTitle}
                    </button>
                    {wordpressShowHelp && (
                      <div className="space-y-1 text-[11px] text-muted-foreground">
                        <p>{tc.wordpress.helpBridge}</p>
                        <p>{tc.wordpress.helpPassword}</p>
                      </div>
                    )}
                    {wordpressError && <p className="text-xs text-destructive">{wordpressError}</p>}
                    <div className="flex gap-2">
                      <button
                        onClick={closeWordPressForm}
                        className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:bg-muted transition-colors min-h-11 sm:min-h-0"
                      >
                        {tc.cancel}
                      </button>
                      <button
                        onClick={() => handleSaveWordPress(sel)}
                        disabled={!wordpressSiteUrl.trim() || !wordpressUsername.trim() || !wordpressApplicationPassword.trim() || connecting === rid}
                        className="text-xs font-medium bg-action text-action-foreground px-3 py-1 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
                      >
                        {connecting === rid ? tc.wordpress.verifyingBtn : tc.wordpress.connectBtn}
                      </button>
                    </div>
                  </div>
                )}
                {showGscForm === rid && (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">{tc.gsc.formHelp}</p>
                    <textarea
                      placeholder={tc.gsc.keyJsonPlaceholder}
                      value={gscKeyJson}
                      onChange={(event) => { setGscKeyJson(event.target.value); setGscError(null); }}
                      autoComplete="off"
                      spellCheck={false}
                      autoFocus={!isPhoneViewport()}
                      rows={5}
                      className="w-full text-[16px] md:text-xs font-mono bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30 resize-y"
                    />
                    <input
                      type="text"
                      placeholder={tc.gsc.defaultSitePlaceholder}
                      value={gscDefaultSite}
                      onChange={(event) => { setGscDefaultSite(event.target.value); setGscError(null); }}
                      onKeyDown={(event) => { if (event.key === "Enter") handleSaveGsc(sel); }}
                      autoComplete="off"
                      spellCheck={false}
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <button
                      onClick={() => setGscShowHelp((visible) => !visible)}
                      className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground transition-colors"
                    >
                      {tc.gsc.helpTitle}
                    </button>
                    {gscShowHelp && (
                      <div className="space-y-1 text-[11px] text-muted-foreground">
                        <p>{tc.gsc.helpStep1}</p>
                        <p>{tc.gsc.helpStep2}</p>
                        <p>{tc.gsc.helpStep3}</p>
                      </div>
                    )}
                    {gscError && <p className="text-xs text-destructive">{gscError}</p>}
                    <div className="flex gap-2">
                      <button
                        onClick={closeGscForm}
                        className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:bg-muted transition-colors min-h-11 sm:min-h-0"
                      >
                        {tc.cancel}
                      </button>
                      <button
                        onClick={() => handleSaveGsc(sel)}
                        disabled={!gscKeyJson.trim() || connecting === rid}
                        className="text-xs font-medium bg-action text-action-foreground px-3 py-1 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
                      >
                        {connecting === rid ? tc.gsc.verifyingBtn : tc.gsc.connectBtn}
                      </button>
                    </div>
                  </div>
                )}
                {showShopifyForm === rid && (
                  <ShopifySetupGate instanceId={shopifyConnectOpts?.instanceId??sel.connectorInstanceId??undefined} reconnect={!shopifyConnectOpts?.addAnother&&Boolean(shopifyConnectOpts?.instanceId??sel.connectorInstanceId)} legacy={<div className="space-y-2">
                    <p className="text-xs text-muted-foreground">{tc.shopify.formHelp}</p>
                    <input
                      type="text"
                      placeholder={tc.shopify.domainPlaceholder}
                      value={shopifyDomain}
                      onChange={(e) => handleShopifyDomainChange(e.target.value)}
                      onBlur={handleShopifyDomainBlur}
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                      autoFocus={!isPhoneViewport()}
                    />
                    {/* Branded-domain resolution feedback: detecting → detected → fallback hint. */}
                    {shopifyResolving ? (
                      <p className="text-xs text-muted-foreground">{tc.shopify.detecting}</p>
                    ) : shopifyResolved && shopifyResolved !== shopifyDomain.trim().toLowerCase() ? (
                      <p className="text-xs text-muted-foreground">
                        {tc.shopify.resolvedPrefix}
                        <span className="font-medium text-foreground">{shopifyResolved}</span>
                      </p>
                    ) : shopifyResolveFailed ? (
                      <p className="text-xs text-muted-foreground">{tc.shopify.resolveHint}</p>
                    ) : null}
                    {/* PRIMARY: the merchant's own app credentials. */}
                    <p className="text-xs text-muted-foreground">{tc.shopify.appLabel}</p>
                    <input
                      type="text"
                      placeholder={tc.shopify.appIdPlaceholder}
                      value={shopifyAppId}
                      onChange={(e) => setShopifyAppId(e.target.value)}
                      autoComplete="off"
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <input
                      type="password"
                      placeholder={tc.shopify.appSecretPlaceholder}
                      value={shopifyAppSecret}
                      onChange={(e) => setShopifyAppSecret(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") startShopifyByoConnect(sel); }}
                      autoComplete="off"
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    {/* Where the credentials come from — the imap
                        passwordHelpTitle disclosure pattern. Needed: the merchant
                        has to create the app and allow our redirect URI first. */}
                    <button
                      onClick={() => setShopifyShowHelp((v) => !v)}
                      className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground transition-colors"
                    >
                      {tc.shopify.appHelpTitle}
                    </button>
                    {shopifyShowHelp && (
                      <div className="space-y-1">
                        <p className="text-[11px] text-muted-foreground">{tc.shopify.appHelpBody}</p>
                        <p className="text-[11px] text-muted-foreground">
                          {tc.shopify.appHelpRedirect}
                          <span className="font-medium text-foreground break-all">
                            {typeof window === "undefined" ? "" : `${window.location.origin}/api/auth/callback/shopify`}
                          </span>
                        </p>
                        <p className="text-[11px] text-muted-foreground">{tc.shopify.tokenHelpScopes}</p>
                      </div>
                    )}
                    {shopifyError && <p className="text-xs text-destructive">{shopifyError}</p>}
                    <div className="flex gap-2">
                      <button
                        onClick={() => {
                          setShowShopifyForm(null);
                          setShopifyDomain(""); setShopifyToken("");
                          setShopifyAppId(""); setShopifyAppSecret("");
                          setShopifyError(null); setShopifyConnectOpts(null);
                          setShopifyResolved(null); setShopifyResolving(false); setShopifyResolveFailed(false);
                          setShopifyShowHelp(false); setShopifyShowPaste(false);
                        }}
                        className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:bg-muted transition-colors min-h-11 sm:min-h-0"
                      >
                        {tc.cancel}
                      </button>
                      <button
                        onClick={() => startShopifyByoConnect(sel)}
                        disabled={!shopifyDomain.trim() || !shopifyAppId.trim() || !shopifyAppSecret.trim() || connecting === rid || shopifyResolving}
                        className="text-xs font-medium bg-action text-action-foreground px-3 py-1 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
                      >
                        {connecting === rid ? tc.shopify.connectingBtn : tc.shopify.appConnectBtn}
                      </button>
                    </div>
                    {/* ESCAPE HATCH: a pre-2026 admin-created custom app still has
                        a pasteable token. Collapsed, because no store created
                        today can produce one. */}
                    <button
                      onClick={() => setShopifyShowPaste((v) => !v)}
                      className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground transition-colors"
                    >
                      {tc.shopify.pasteToggle}
                    </button>
                    {shopifyShowPaste && (
                      <div className="space-y-2 border-l-2 border-border pl-3">
                        <p className="text-[11px] text-muted-foreground">{tc.shopify.pasteHelp}</p>
                        <input
                          type="password"
                          placeholder={tc.shopify.tokenPlaceholder}
                          value={shopifyToken}
                          onChange={(e) => setShopifyToken(e.target.value)}
                          onKeyDown={(e) => { if (e.key === "Enter") handleSaveShopifyToken(sel); }}
                          autoComplete="off"
                          className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                        />
                        <p className="text-[11px] text-muted-foreground">{tc.shopify.tokenHelpNotSecret}</p>
                        <button
                          onClick={() => handleSaveShopifyToken(sel)}
                          disabled={!shopifyDomain.trim() || !shopifyToken.trim() || connecting === rid || shopifyResolving}
                          className="text-xs font-medium border border-border px-3 py-1 rounded-lg hover:bg-muted disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
                        >
                          {connecting === rid ? tc.shopify.verifyingBtn : tc.shopify.connectBtn}
                        </button>
                      </div>
                    )}
                  </div>}/>
                )}

                {/* GCS bring-your-own storage form — SA key + bucket, validated
                    server-side before the binding is saved. */}
                {showGcsForm === rid && (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">{tc.gcs.formHelp}</p>
                    <textarea
                      placeholder={tc.gcs.keyPlaceholder}
                      value={gcsKey}
                      onChange={(e) => setGcsKey(e.target.value)}
                      rows={4}
                      className="w-full text-[16px] md:text-sm font-mono bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                      autoFocus={!isPhoneViewport()}
                    />
                    <input
                      type="text"
                      placeholder={tc.gcs.bucketPlaceholder}
                      value={gcsBucket}
                      onChange={(e) => setGcsBucket(e.target.value)}
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <input
                      type="text"
                      placeholder={tc.gcs.projectIdPlaceholder}
                      value={gcsProjectId}
                      onChange={(e) => setGcsProjectId(e.target.value)}
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <p className="text-[11px] text-muted-foreground">{tc.gcs.leastPriv}</p>
                    <p className="text-[11px] text-muted-foreground">{tc.gcs.regionNote}</p>
                    {gcsError && <p className="text-xs text-destructive">{gcsError}</p>}
                    <div className="flex gap-2">
                      <button
                        onClick={() => { setShowGcsForm(null); setGcsKey(""); setGcsBucket(""); setGcsProjectId(""); setGcsError(null); }}
                        className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:bg-muted transition-colors min-h-11 sm:min-h-0"
                      >
                        {tc.cancel}
                      </button>
                      <button
                        onClick={() => handleSaveGcs(sel)}
                        disabled={!gcsKey.trim() || !gcsBucket.trim() || connecting === rid}
                        className="text-xs font-medium bg-action text-action-foreground px-3 py-1 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
                      >
                        {connecting === rid ? tc.gcs.validatingBtn : tc.gcs.connectBtn}
                      </button>
                    </div>
                  </div>
                )}

                {/* S3-compatible bring-your-own storage form — bucket + region +
                    endpoint + access/secret keys, validated server-side before
                    the binding is saved. */}
                {showS3Form === rid && (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">{tc.s3.formHelp}</p>
                    <input
                      type="text"
                      placeholder={tc.s3.bucketPlaceholder}
                      value={s3Bucket}
                      onChange={(e) => setS3Bucket(e.target.value)}
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                      autoFocus={!isPhoneViewport()}
                    />
                    <input
                      type="text"
                      placeholder={tc.s3.regionPlaceholder}
                      value={s3Region}
                      onChange={(e) => setS3Region(e.target.value)}
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <input
                      type="text"
                      placeholder={tc.s3.endpointPlaceholder}
                      value={s3Endpoint}
                      onChange={(e) => setS3Endpoint(e.target.value)}
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <input
                      type="text"
                      placeholder={tc.s3.accessKeyPlaceholder}
                      value={s3AccessKeyId}
                      onChange={(e) => setS3AccessKeyId(e.target.value)}
                      autoComplete="off"
                      className="w-full text-[16px] md:text-sm font-mono bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <input
                      type="password"
                      placeholder={tc.s3.secretKeyPlaceholder}
                      value={s3SecretKey}
                      onChange={(e) => setS3SecretKey(e.target.value)}
                      autoComplete="off"
                      className="w-full text-[16px] md:text-sm font-mono bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <p className="text-[11px] text-muted-foreground">{tc.s3.leastPriv}</p>
                    <p className="text-[11px] text-muted-foreground">{tc.s3.endpointNote}</p>
                    {s3Error && <p className="text-xs text-destructive">{s3Error}</p>}
                    <div className="flex gap-2">
                      <button
                        onClick={() => { setShowS3Form(null); setS3Bucket(""); setS3Region(""); setS3Endpoint(""); setS3AccessKeyId(""); setS3SecretKey(""); setS3Error(null); }}
                        className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:bg-muted transition-colors min-h-11 sm:min-h-0"
                      >
                        {tc.cancel}
                      </button>
                      <button
                        onClick={() => handleSaveS3(sel)}
                        disabled={!s3Bucket.trim() || !s3AccessKeyId.trim() || !s3SecretKey.trim() || connecting === rid}
                        className="text-xs font-medium bg-action text-action-foreground px-3 py-1 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
                      >
                        {connecting === rid ? tc.s3.validatingBtn : tc.s3.connectBtn}
                      </button>
                    </div>
                  </div>
                )}

                {showLocalForm === rid && (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">{tc.local.formHelp}</p>
                    <input
                      type="text"
                      placeholder={tc.local.pathPlaceholder}
                      value={localDirPath}
                      onChange={(e) => setLocalDirPath(e.target.value)}
                      className="w-full text-[16px] md:text-sm font-mono bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                      autoFocus={!isPhoneViewport()}
                    />
                    <p className="text-[11px] text-muted-foreground">{tc.local.pathNote}</p>
                    {localDirError && <p className="text-xs text-destructive">{localDirError}</p>}
                    <div className="flex gap-2">
                      <button
                        onClick={() => { setShowLocalForm(null); setLocalDirPath(""); setLocalDirError(null); }}
                        className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:bg-muted transition-colors min-h-11 sm:min-h-0"
                      >
                        {tc.cancel}
                      </button>
                      <button
                        onClick={() => handleSaveLocal(sel)}
                        disabled={!workspaceId || !localDirPath.trim() || connecting === rid}
                        className="text-xs font-medium bg-action text-action-foreground px-3 py-1 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
                      >
                        {connecting === rid ? tc.local.scanningBtn : tc.local.connectBtn}
                      </button>
                    </div>
                  </div>
                )}

                {showCliForm === rid && (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">{tc.cli.formHelp}</p>
                    <input
                      type="text"
                      placeholder={tc.cli.labelPlaceholder}
                      value={newCliLabel}
                      onChange={(e) => setNewCliLabel(e.target.value)}
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                      autoFocus={!isPhoneViewport()}
                    />
                    <input
                      type="text"
                      placeholder={tc.cli.pathPlaceholder}
                      value={newCliBinaryPath}
                      onChange={(e) => setNewCliBinaryPath(e.target.value)}
                      className="w-full text-[16px] md:text-sm font-mono bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <input
                      type="text"
                      placeholder={tc.cli.argsPlaceholder}
                      value={newCliArgs}
                      onChange={(e) => setNewCliArgs(e.target.value)}
                      className="w-full text-[16px] md:text-sm font-mono bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <input
                      type="text"
                      placeholder={tc.cli.cwdPlaceholder}
                      value={newCliCwd}
                      onChange={(e) => setNewCliCwd(e.target.value)}
                      className="w-full text-[16px] md:text-sm font-mono bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <p className="text-[11px] text-muted-foreground">{tc.cli.pathNote}</p>
                    {newCliError && <p className="text-xs text-destructive">{newCliError}</p>}
                    <div className="flex gap-2">
                      <button
                        onClick={() => { setShowCliForm(null); setNewCliLabel(""); setNewCliBinaryPath(""); setNewCliArgs(""); setNewCliCwd(""); setNewCliError(null); }}
                        className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:bg-muted transition-colors min-h-11 sm:min-h-0"
                      >
                        {tc.cancel}
                      </button>
                      <button
                        onClick={() => handleSaveCli(sel)}
                        disabled={!newCliLabel.trim() || !newCliBinaryPath.trim() || connecting === rid}
                        className="text-xs font-medium bg-action text-action-foreground px-3 py-1 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
                      >
                        {connecting === rid ? tc.cli.connectingBtn : tc.cli.connectBtn}
                      </button>
                    </div>
                  </div>
                )}

                {/* Company mailbox (imap) connected card — archive sync status
                    + the D9 backfill consent (preflight counts, scope choices,
                    Later first-class). Bound to THIS mailbox instance
                    (multi-account: each connected mailbox has its own row). */}
                {sel.id === "imap" && sel.connected && (
                  <ImapSyncPanel instanceId={sel.connectorInstanceId} />
                )}

                {/* Company mailbox (imap) form — one dialog, progressive
                    disclosure: email resolves the MX preset on blur; Advanced
                    expands host/port fields for unrecognized servers. Verified
                    live server-side before anything is stored. */}
                {showImapForm === rid && (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">{tc.imap.formHelp}</p>
                    <input
                      type="email"
                      placeholder={tc.imap.emailPlaceholder}
                      value={imapEmail}
                      onChange={(e) => { setImapEmail(e.target.value); setImapResolved(false); setImapPreset(null); }}
                      onBlur={() => { if (!imapResolved) void handleResolveImapPreset(); }}
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                      autoFocus={!isPhoneViewport()}
                    />
                    {imapDetecting && <p className="text-[11px] text-muted-foreground">{tc.imap.detecting}</p>}
                    {!imapDetecting && imapPreset?.presetId === "alimail" && (
                      <p className="text-[11px] text-primary">{tc.imap.detectedAlimail}</p>
                    )}
                    {!imapDetecting && imapPreset?.presetId === "gmail" && (
                      <p className="text-[11px] text-primary">{tc.imap.detectedGmail}</p>
                    )}
                    {!imapDetecting && imapResolved && !imapPreset && (
                      <p className="text-[11px] text-muted-foreground">{tc.imap.notDetected}</p>
                    )}
                    <input
                      type="password"
                      placeholder={tc.imap.passwordPlaceholder}
                      value={imapPassword}
                      onChange={(e) => setImapPassword(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") handleSaveImap(sel); }}
                      autoComplete="off"
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <button
                      onClick={() => setImapShowHelp((v) => !v)}
                      className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground transition-colors"
                    >
                      {tc.imap.passwordHelpTitle}
                    </button>
                    {imapShowHelp && (
                      <p className="text-[11px] text-muted-foreground">
                        {imapPreset?.presetId === "alimail"
                          ? tc.imap.passwordHelpAlimail
                          : imapPreset?.presetId === "gmail"
                            ? tc.imap.passwordHelpGmail
                            : tc.imap.passwordHelpGeneric}
                      </p>
                    )}
                    {!imapShowAdvanced && (
                      <button
                        onClick={() => setImapShowAdvanced(true)}
                        className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground transition-colors"
                      >
                        {tc.imap.advancedToggle}
                      </button>
                    )}
                    {imapShowAdvanced && (
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          type="text"
                          placeholder={tc.imap.imapHostPlaceholder}
                          value={imapHostIn}
                          onChange={(e) => setImapHostIn(e.target.value)}
                          className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                        />
                        <input
                          type="text"
                          inputMode="numeric"
                          placeholder={tc.imap.imapPortPlaceholder}
                          value={imapPortIn}
                          onChange={(e) => setImapPortIn(e.target.value)}
                          className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                        />
                        <input
                          type="text"
                          placeholder={tc.imap.smtpHostPlaceholder}
                          value={imapSmtpHostIn}
                          onChange={(e) => setImapSmtpHostIn(e.target.value)}
                          className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                        />
                        <input
                          type="text"
                          inputMode="numeric"
                          placeholder={tc.imap.smtpPortPlaceholder}
                          value={imapSmtpPortIn}
                          onChange={(e) => setImapSmtpPortIn(e.target.value)}
                          className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                        />
                      </div>
                    )}
                    {imapError && <p className="text-xs text-destructive">{imapError}</p>}
                    <div className="flex gap-2">
                      <button
                        onClick={() => {
                          setShowImapForm(null);
                          setImapEmail(""); setImapPassword(""); setImapPreset(null); setImapResolved(false);
                          setImapShowAdvanced(false); setImapShowHelp(false); setImapError(null);
                          setImapHostIn(""); setImapPortIn("993"); setImapSmtpHostIn(""); setImapSmtpPortIn("465");
                        }}
                        className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:bg-muted transition-colors min-h-11 sm:min-h-0"
                      >
                        {tc.cancel}
                      </button>
                      <button
                        onClick={() => handleSaveImap(sel)}
                        disabled={!imapEmail.trim().includes("@") || !imapPassword || connecting === rid}
                        className="text-xs font-medium bg-action text-action-foreground px-3 py-1 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
                      >
                        {connecting === rid ? tc.imap.verifyingBtn : tc.imap.connectBtn}
                      </button>
                    </div>
                  </div>
                )}

                {/* "Add another GitHub account" — nickname + PAT, creates a NEW
                    instance. Anchored to the primary row. */}
                {addAnotherFor === sel.id && sel.isPrimary && (
                  <div className="space-y-2 border border-primary/30 rounded-lg p-3">
                    <div className="text-[13px] font-medium">{tc.addAnotherAccount.replace("{name}", sel.name)}</div>
                    <input
                      type="text"
                      placeholder={tc.nicknamePlaceholder}
                      value={addLabel}
                      onChange={(e) => setAddLabel(e.target.value)}
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                      autoFocus={!isPhoneViewport()}
                    />
                    <input
                      type="password"
                      placeholder={tc.tokenPlaceholderGh}
                      value={addPat}
                      onChange={(e) => setAddPat(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") handleSaveAddAnother(sel.id); }}
                      className="w-full text-[16px] md:text-sm bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <div className="flex gap-2">
                      <button
                        onClick={() => { setAddAnotherFor(null); setAddPat(""); setAddLabel(""); }}
                        className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:bg-muted transition-colors min-h-11 sm:min-h-0"
                      >
                        {tc.cancel}
                      </button>
                      <button
                        onClick={() => handleSaveAddAnother(sel.id)}
                        disabled={!addPat.trim() || connecting === `add:${sel.id}`}
                        className="text-xs font-medium bg-action text-action-foreground px-3 py-1 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
                      >
                        {connecting === `add:${sel.id}` ? tc.savingBtn : tc.addAccountBtn}
                      </button>
                    </div>
                  </div>
                )}

                {/* Built-in explainer — replaces the workspace-access card.
                    Built-ins are workspace-native; the personal-connection
                    expose/revoke grant flow doesn't apply to them. */}
                {builtin && (
                  <div className="rounded-lg border border-border px-4 py-3">
                    <div className="text-[13px] font-medium">
                      {tc.builtinCardTitle}
                    </div>
                    <p className="mt-0.5 text-[12px] text-muted-foreground">
                      {tc.builtinCardDesc}
                    </p>
                  </div>
                )}

                {/* Workspace access — the ONE place sharing state is stated
                    instead of implied: the expose / revoke pair over the
                    connector_grant. Shown in solo workspaces too — exposure is
                    what surfaces a connector on this workspace's config
                    pickers (the Knowledge GitHub picker), not just what
                    teammates see. */}
                {sel.connected && !builtin && !sel.msGraphChatOnly && (
                  <div className="rounded-lg border border-border px-4 py-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium">
                          {tc.workspaceAccessTitle}
                        </div>
                        {instanceId && exposedGrants[instanceId] ? (
                          <p className="mt-0.5 text-[12px] text-muted-foreground">
                            {tc.exposeRowExposed}
                          </p>
                        ) : (
                          <>
                            <p className="mt-0.5 text-[12px] text-muted-foreground">
                              {tc.workspacePersonalNote}
                            </p>
                            <p className="mt-0.5 text-[12px] text-muted-foreground">
                              {tc.exposeRowDesc}
                            </p>
                          </>
                        )}
                        {instanceId && exposeError === instanceId && (
                          <div className="mt-0.5 text-[11px] text-destructive">
                            {tc.exposeRowError}
                          </div>
                        )}
                      </div>
                      {instanceId && (
                        exposedGrants[instanceId] ? (
                          <button
                            type="button"
                            onClick={() => handleRevokeExpose(instanceId)}
                            className="shrink-0 rounded-lg border border-border px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-destructive/30 hover:text-destructive min-h-11 sm:min-h-0"
                          >
                            {tc.exposeRowRevoke}
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleExpose(instanceId)}
                            className="shrink-0 rounded-lg border border-border px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground min-h-11 sm:min-h-0"
                          >
                            {tc.exposeRowExpose}
                          </button>
                        )
                      )}
                    </div>

                    {/* Transfer to workspace — hand ownership to the team
                        (scope='user' -> 'workspace'). Parallel to Share, but a
                        one-way ownership change; the credential rides along.
                        [COMP:web/workspace-connector-manage] */}
                    {instanceId && active && (
                      <div className="mt-3 border-t border-border pt-3">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium">{tc.transferTitle}</div>
                            <p className="mt-0.5 text-[12px] text-muted-foreground">{tc.transferDesc}</p>
                            {transferError === instanceId && (
                              <div className="mt-0.5 text-[11px] text-destructive">{tc.transferErrorMsg}</div>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => handleTransfer(sel)}
                            disabled={transferringId === instanceId}
                            className="shrink-0 rounded-lg border border-border px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/30 hover:text-foreground disabled:opacity-50 min-h-11 sm:min-h-0"
                          >
                            {transferringId === instanceId ? tc.transferringBtn : tc.transferBtn}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Tabs: Tools / Settings (settings only for custom + configurable
                    built-ins). Built-in primitives always show their tools —
                    the per-tool allow/ask/block governance is the point of
                    the page for them. */}
                {/* A personal connection (neither exposed nor transferred) is
                    not related to this workspace: no Tools / Settings tabs,
                    only a placeholder pointing at the Expose / Transfer card. */}
                {personalOnly && !sel.msGraphChatOnly && !STORAGE_CONNECTOR_IDS.has(sel.id) && (
                  <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-[13px] text-muted-foreground">
                    {tc.personalConnectorPlaceholder}
                  </div>
                )}

                {(sel.connected || builtin) && !personalOnly && !sel.msGraphChatOnly && !STORAGE_CONNECTOR_IDS.has(sel.id) && (
                  <>
                    <div className="flex gap-0 border-b border-border">
                      <button
                        onClick={() => {
                          const toolKey = sel.id === "cli" ? sel.connectorInstanceId : sel.id;
                          setExpandTab("tools");
                          if (toolKey && !toolsMap[toolKey]) loadTools(sel.id, sel.id === "cli" ? sel.connectorInstanceId : undefined);
                        }}
                        className={`text-xs font-medium px-3 py-3 sm:py-1.5 border-b-2 transition-colors ${expandTab === "tools" ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:text-foreground"}`}
                      >
                        {tc.tabTools}
                      </button>
                      {sel.connectorInstanceId && (
                        <button
                          onClick={() => {
                            setExpandTab("settings");
                            if (sel.id === "cli" && sel.connectorInstanceId) void loadCliConfig(sel.connectorInstanceId);
                            else if (CONFIGURABLE_CONNECTORS.has(sel.id) || sel.custom) {
                              const cfg = configTarget(sel);
                              if (!configMap[cfg.key]) void loadConfig(cfg);
                            }
                          }}
                          className={`text-xs font-medium px-3 py-3 sm:py-1.5 border-b-2 transition-colors ${expandTab === "settings" ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:text-foreground"}`}
                        >
                          {tc.tabSettings}
                        </button>
                      )}
                    </div>

                    {/* Tools tab */}
                    {expandTab === "tools" && (() => {
                      const toolKey = sel.id === "cli" ? sel.connectorInstanceId : sel.id;
                      const entry = toolKey ? toolsMap[toolKey] : undefined;
                      return (
                        <ConnectorToolList
                          connectorId={sel.id}
                          loading={entry?.loading}
                          tools={(entry?.tools ?? []).map((tool) => ({
                            name: tool.name,
                            description: tool.description,
                            classification: tool.classification,
                            currentPolicy: tool.policy as ToolPolicy,
                          }))}
                          onPolicyChange={(toolName, policy) =>
                            handlePolicyChange(toolKey ?? sel.id, entry?.serverName ?? sel.id, toolName, policy)
                          }
                        />
                      );
                    })()}

                    {expandTab === "settings" && connectorSettingsBody(sel, rid)}
                  </>
                )}
              </div>
            );
          })()}
        </div>
      </div>

      {/* Link to assistant-level permissions */}
      {activeAssistantId && (
        <div className="text-[13px] text-muted-foreground">
          {tc.perAssistantPermsPrefix}{" "}
          <Link
            href={`/w/${workspaceId}/studio/assistants?assistant=${activeAssistantId}&tab=connectors`}
            className="text-primary hover:underline font-medium"
          >
            {tc.assistantConnectorsTab}
          </Link>
          .
        </div>
      )}
    </div>
  );
}

// ── Studio -> Connectors page — master-detail ──
//
// No in-page <h1>: the StudioTopbar breadcrumb names the section
// (docs/architecture/features/studio.md → "Page headers"). The description +
// the Add menu render as the list's intro row.

export default function ConnectorsPage() {
  return <ConnectorsList />;
}

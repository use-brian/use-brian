"use client";


import { publicRuntimeConfig } from "@/lib/runtime-public-config";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { authFetch } from "@/lib/auth-fetch";
import {
  WORKSPACE_IDENTITY_REFRESH_EVENT,
  type WorkspaceIdentityRefreshDetail,
} from "@/lib/workspace-identity-events";
import { ORGANIZATION_CHANGED_EVENT } from "@/lib/api/workspace-access";
import { updateWorkspacePickerPreferences } from "@/lib/api/workspaces";
import type { HomeAppEntry } from "@use-brian/shared/home-apps";

const API_URL = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";

export type WorkspaceContextValue = {
  workspaceId: string;
  name: string;
  /** Generated landmark fallback. */
  iconSeed?: number | null;
  /** Versioned public proxy URL for an uploaded workspace picture. */
  iconUrl?: string | null;
  role: "owner" | "admin" | "member";
  /** False while a changed membership is awaiting confirmation. */
  membershipConfirmed?: boolean;
  /**
   * The requesting member's own data clearance (migration 153). The doc
   * page-header clearance pill bounds its picker to this — a member can't set
   * a page above their own clearance (the PATCH route enforces the same).
   */
  clearance: "public" | "internal" | "confidential";
  /**
   * Identity of the requesting user — used by collaborative surfaces
   * to dedupe own-events from bus broadcasts and skip presence flicker
   * for self.
   */
  me: { id: string };
  /**
   * Ordered Home mini-app config from the workspace detail response. Present
   * on current web/desktop shells so the persistent sidebar can seed exact
   * navigation before its background revalidation; optional for older cached
   * desktop snapshots and lightweight test providers.
   */
  homeApps?: HomeAppEntry[];
};

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

/**
 * Rename broadcast — the provider's `value` is a static snapshot (fetched by
 * the Next server layout, or once by the desktop SPA's `WorkspaceShell`), so a
 * client-side rename in the settings modal would otherwise stay stale in every
 * `ctx.name` consumer (the top-left switcher trigger, breadcrumbs, …) until a
 * full reload — `router.refresh()` is not an option because the desktop shim
 * makes it a no-op. The settings rename dispatches this event after a
 * successful PATCH; the provider applies it as an override when the workspace
 * id matches. Same window-event pattern as the settings modal's
 * `OPEN_SETTINGS_EVENT`.
 */
export const WORKSPACE_RENAMED_EVENT = "brian:workspace-renamed";
export const WORKSPACE_ICON_CHANGED_EVENT = "brian:workspace-icon-changed";

export type WorkspaceRenamedDetail = { workspaceId: string; name: string };
export type WorkspaceIconChangedDetail = {
  workspaceId: string;
  iconSeed: number | null;
  iconUrl: string | null;
};

export function emitWorkspaceRenamed(detail: WorkspaceRenamedDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<WorkspaceRenamedDetail>(WORKSPACE_RENAMED_EVENT, { detail }),
  );
}

export function emitWorkspaceIconChanged(
  detail: WorkspaceIconChangedDetail,
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<WorkspaceIconChangedDetail>(WORKSPACE_ICON_CHANGED_EVENT, {
      detail,
    }),
  );
}

/**
 * Pure core of the provider's rename override (unit-tested — app-web vitest
 * has no DOM to dispatch real events into). Applies the last observed rename
 * to the static snapshot only when it targets the same workspace; a rename of
 * another workspace (or none) leaves the snapshot untouched, reference
 * included, so memoized consumers don't re-render.
 */
export function applyWorkspaceRename(
  base: WorkspaceContextValue,
  renamed: WorkspaceRenamedDetail | null,
): WorkspaceContextValue {
  if (!renamed || renamed.workspaceId !== base.workspaceId) return base;
  if (renamed.name === base.name) return base;
  return { ...base, name: renamed.name };
}

/** Pure custom-icon override used by the provider and unit tests. */
export function applyWorkspaceIcon(
  base: WorkspaceContextValue,
  changed: WorkspaceIconChangedDetail | null,
): WorkspaceContextValue {
  if (!changed || changed.workspaceId !== base.workspaceId) return base;
  if (
    changed.iconSeed === (base.iconSeed ?? null) &&
    changed.iconUrl === (base.iconUrl ?? null)
  ) {
    return base;
  }
  return {
    ...base,
    iconSeed: changed.iconSeed,
    iconUrl: changed.iconUrl,
  };
}

export function WorkspaceContextProvider(props: {
  value: WorkspaceContextValue;
  children: ReactNode;
  /** Desktop may point at a user-selected API origin. */
  apiUrl?: string;
}) {
  // Latest rename observed on this mount. Kept as {id, name} so an override
  // for one workspace never leaks onto another after a route change (the
  // provider instance survives `/w/[id]` param swaps — parent layouts don't
  // remount on child navigation).
  const [renamed, setRenamed] = useState<WorkspaceRenamedDetail | null>(null);
  const [iconChanged, setIconChanged] =
    useState<WorkspaceIconChangedDetail | null>(null);

  const { workspaceId, me, role, clearance } = props.value;
  const apiUrl = props.apiUrl ?? API_URL;
  const membershipKey = JSON.stringify([apiUrl, workspaceId, me.id, role, clearance]);
  const [membership, setMembership] = useState<{
    key: string;
    confirmed: boolean;
    role: WorkspaceContextValue["role"];
    clearance: WorkspaceContextValue["clearance"];
  } | null>(null);

  // Any real workspace open counts as recent, including a direct/deep link
  // that never passed through picker chrome. This is a non-critical navigation
  // preference write and never blocks the workspace shell.
  const recordedOpen = useRef<string | null>(null);
  useEffect(() => {
    const entry = JSON.stringify([
      props.apiUrl ?? API_URL,
      props.value.workspaceId,
      props.value.me.id,
    ]);
    // Effect replay is the same entry; a real remount or identity transition
    // gets a new attempt. Do not reset this in effect cleanup.
    if (recordedOpen.current === entry) return;
    recordedOpen.current = entry;
    void updateWorkspacePickerPreferences(
      props.value.workspaceId,
      { opened: true },
      props.apiUrl,
    ).catch(() => {});
  }, [props.apiUrl, props.value.workspaceId, props.value.me.id]);

  useEffect(() => {
    function onRenamed(e: Event) {
      const detail = (e as CustomEvent<WorkspaceRenamedDetail>).detail;
      if (!detail?.workspaceId || !detail.name) return;
      setRenamed(detail);
    }
    window.addEventListener(WORKSPACE_RENAMED_EVENT, onRenamed);
    return () => window.removeEventListener(WORKSPACE_RENAMED_EVENT, onRenamed);
  }, []);

  useEffect(() => {
    function onIconChanged(e: Event) {
      const detail = (e as CustomEvent<WorkspaceIconChangedDetail>).detail;
      if (!detail?.workspaceId) return;
      setIconChanged(detail);
    }
    window.addEventListener(WORKSPACE_ICON_CHANGED_EVENT, onIconChanged);
    return () =>
      window.removeEventListener(WORKSPACE_ICON_CHANGED_EVENT, onIconChanged);
  }, []);

  // Cross-tab/device/team repair. `workspace_config` is a signal, not pushed
  // data, so re-read identity and membership through the authenticated
  // detail route. The initiating tab also applies the direct events above and
  // does not wait for this round-trip.
  useEffect(() => {
    let revision = 0;
    setMembership(null);
    async function onIdentityRefresh(e: Event) {
      const detail = (e as CustomEvent<WorkspaceIdentityRefreshDetail>).detail;
      if (detail?.workspaceId !== workspaceId) return;
      const current = ++revision;
      function invalidateMembership() {
        setMembership(previous => ({
          key: membershipKey, confirmed: false,
          role: previous?.key === membershipKey ? previous.role : role,
          clearance: previous?.key === membershipKey ? previous.clearance : clearance,
        }));
      }
      if (!detail.catchUp) invalidateMembership();
      try {
        const res = await authFetch(
          `${apiUrl}/api/workspaces/${encodeURIComponent(workspaceId)}`,
        );
        if (current !== revision) return;
        if (!res.ok) {
          if ([401, 403, 404].includes(res.status)) invalidateMembership();
          return;
        }
        const next = (await res.json()) as {
          name?: string;
          iconSeed?: number | null;
          iconUrl?: string | null;
          me?: { id?: string };
          id?: string;
          role?: WorkspaceContextValue["role"];
          clearance?: WorkspaceContextValue["clearance"];
        };
        if (current !== revision) return;
        if (next.id !== workspaceId || next.me?.id !== me.id
            || !(next.role === "owner" || next.role === "admin" || next.role === "member")
            || !(next.clearance === "public" || next.clearance === "internal" || next.clearance === "confidential")) {
          invalidateMembership();
          return;
        }
        setMembership({ key: membershipKey, confirmed: true, role: next.role, clearance: next.clearance });
        if (typeof next.name === "string" && next.name) {
          emitWorkspaceRenamed({
            workspaceId,
            name: next.name,
          });
        }
        emitWorkspaceIconChanged({
          workspaceId,
          iconSeed: next.iconSeed ?? null,
          iconUrl: next.iconUrl ?? null,
        });
      } catch {
        // Non-fatal chrome repair. The next stream reconnect/tab wake retries.
      }
    }
    window.addEventListener(
      WORKSPACE_IDENTITY_REFRESH_EVENT,
      onIdentityRefresh,
    );
    window.addEventListener(ORGANIZATION_CHANGED_EVENT, onIdentityRefresh);
    return () => {
      revision++;
      window.removeEventListener(ORGANIZATION_CHANGED_EVENT, onIdentityRefresh);
      window.removeEventListener(
        WORKSPACE_IDENTITY_REFRESH_EVENT,
        onIdentityRefresh,
      );
    };
  }, [apiUrl, workspaceId, me.id, role, clearance, membershipKey]);

  const value = useMemo<WorkspaceContextValue>(
    () =>
      applyWorkspaceIcon(
        applyWorkspaceRename(membership?.key === membershipKey
          ? { ...props.value, role: membership.role, clearance: membership.clearance, membershipConfirmed: membership.confirmed }
          : props.value, renamed),
        iconChanged,
      ),
    [props.value, membership, membershipKey, renamed, iconChanged],
  );

  return (
    <WorkspaceContext.Provider value={value}>
      {props.children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspaceContext(): WorkspaceContextValue {
  const value = useContext(WorkspaceContext);
  if (!value) {
    throw new Error(
      "useWorkspaceContext must be used inside a WorkspaceContextProvider",
    );
  }
  return value;
}

/** Decorative media outside an authenticated workspace must not invent an identity. */
export function useOptionalWorkspaceContext(): WorkspaceContextValue | null {
  return useContext(WorkspaceContext);
}

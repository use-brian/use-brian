import { publicRuntimeConfig } from "@/lib/runtime-public-config";
import { desktopBridge, isDesktopAuth } from "@/lib/desktop-auth-source";
import { getUserInfo } from "@/lib/user";
import { SURFACE_CONTENT_LEASE_MS, OFFLINE_AUTHORITY_MS } from "./surface-content-cache";

export function feedMemberScope(workspaceId: string): string {
  const viewer = isDesktopAuth() ? desktopBridge()?.getUserId?.() : getUserInfo()?.id;
  const origin = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";
  return `${workspaceId}:${viewer ?? ""}:${encodeURIComponent(origin)}:member-v1`;
}

const memoryGeneration = new Map<string, string>();

export function feedMemberGeneration(workspaceId: string): string {
  const key = `feed-authority:${feedMemberScope(workspaceId)}`;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const stored = window.localStorage.getItem(key);
      const fallback = memoryGeneration.get(key);
      if (fallback) return fallback;
      if (stored) return stored;
      const generation = crypto.randomUUID();
      window.localStorage.setItem(key, generation);
      return generation;
    }
  } catch { /* Storage-disabled browsers use a page-local generation. */ }
  const existing = memoryGeneration.get(key) ?? crypto.randomUUID();
  memoryGeneration.set(key, existing);
  return existing;
}

export function expireFeedMemberAuthority(workspaceId: string): void {
  const key = `feed-authority:${feedMemberScope(workspaceId)}`;
  const generation = crypto.randomUUID();
  try {
    window.localStorage.setItem(key, generation);
    memoryGeneration.delete(key);
  } catch { memoryGeneration.set(key, generation); }
}

export type FeedMemberAuthority = { workspaceId: string; scope: string; generation: string; authorizedUntil: number };

export function feedMemberRemaining(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  const record = value as Partial<FeedMemberAuthority>;
  if (!record.workspaceId || record.scope !== feedMemberScope(record.workspaceId)
    || record.generation !== feedMemberGeneration(record.workspaceId) || typeof record.authorizedUntil !== "number" || !Number.isFinite(record.authorizedUntil)) return 0;
  const remaining = record.authorizedUntil - Date.now();
  return remaining > OFFLINE_AUTHORITY_MS ? 0 : Math.max(0, remaining);
}

export const feedWorkspaceLifecycle = {
  expiresInMs: (record: unknown) => Math.min(SURFACE_CONTENT_LEASE_MS, feedMemberRemaining(record)),
  keepInflightOnExpiry: true,
};

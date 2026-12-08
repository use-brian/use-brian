/**
 * [COMP:app-web/feed-surface-cache] A failed or timed-out profiles read keeps
 * the last-known connections. Before this, the loader swallowed the failure
 * into `[]`, so a slow API painted a real, just-made X connection as "not
 * connected" (docs/architecture/feed/twitter.md -> "Return landing").
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({ record: null as unknown }));
const profiles = vi.hoisted(() => ({ next: vi.fn(), assistants: vi.fn() }));

vi.mock("@/lib/offline/feed-cache", () => ({
  feedCachedJson: async () => ({ id: "ws-1", name: "Team", role: "owner", me: { id: "u1" } }),
  feedOwner: () => "u1",
  feedPaintFirst: async (_k: string, _disk: unknown, network: () => Promise<unknown>) => network(),
  isAuthoritativeFeedDenial: (error: unknown) => error instanceof SurfaceCacheEvictionError,
  readFeedCachedJson: async () => disk.record,
  writeFeedCachedJson: async (_p: string, value: unknown) => {
    disk.record = value;
  },
  deleteFeedCachedJson: async () => { disk.record = null; },
}));
vi.mock("@/lib/offline/feed-offline", () => ({ mergeLocalFeedSessions: (x: unknown) => x }));
vi.mock("@/lib/api/brand", () => ({ fetchWorkspaceBrand: async () => null }));
vi.mock("@/lib/edition", () => ({
  deploymentCapabilities: () => ({ managedInfrastructure: true, hostedUpgradePrompts: false }),
}));
vi.mock("@/lib/api/feed", () => ({
  fetchFeedTeamProfiles: () => profiles.next(),
  fetchFeedAssistantDirectory: () => profiles.assistants(),
  fetchFeedCloudLink: async () => ({ state: "native" }),
  fetchFeedDraftSessions: async () => [],
  fetchFeedIdeas: async () => [],
  fetchPlanBrief: async () => null,
  fetchPlanSlots: async () => [],
}));

import { SurfaceCacheEvictionError } from "@/lib/surface-cache";
import { expireFeedMemberAuthority } from "@/lib/offline/feed-member-authority";
import { forgetFeedProfile, loadFeedWorkspaceRecord } from "@/lib/feed-surface-cache";

const X = { platform: "twitter", platformHandle: "example_handle", assistantId: "a-1" };

describe("[COMP:app-web/feed-surface-cache] profiles read failure", () => {
  beforeEach(() => {
    disk.record = null;
    profiles.next.mockReset();
    profiles.assistants.mockReset().mockResolvedValue([{id: "a-1", name: "Voice", kind: "app", appType: "distribution"}]);
  });

  it("retains a known voice on timeout and accepts a confirmed empty roster", async () => {
    const voice = { id: "a-1", name: "Voice" };
    profiles.next.mockResolvedValue([]);
    profiles.assistants.mockResolvedValueOnce([{...voice, kind: "app", appType: "distribution"}]);
    await loadFeedWorkspaceRecord("ws-1", "k-5");
    profiles.assistants.mockRejectedValueOnce(new Error("timeout"));
    expect((await loadFeedWorkspaceRecord("ws-1", "k-5")).assistants).toEqual([voice]);
    profiles.assistants.mockResolvedValueOnce([]);
    expect((await loadFeedWorkspaceRecord("ws-1", "k-5")).assistants).toEqual([]);
  });

  it("keeps an unverified first roster read out of voice onboarding", async () => {
    profiles.next.mockResolvedValue([]);
    profiles.assistants.mockRejectedValueOnce(new Error("timeout"));
    await expect(loadFeedWorkspaceRecord("ws-1", "k-6")).rejects.toThrow();
    expect(disk.record).toBeNull();
  });

  it("keeps the last-known profiles when the read fails", async () => {
    profiles.next.mockResolvedValueOnce([X]);
    expect((await loadFeedWorkspaceRecord("ws-1", "k-1")).profiles).toEqual([X]);

    profiles.next.mockRejectedValueOnce(new Error("timeout"));
    expect((await loadFeedWorkspaceRecord("ws-1", "k-1")).profiles).toEqual([X]);
  });

  it("removes retained profiles excluded by the latest member directory", async () => {
    profiles.next.mockResolvedValueOnce([X]);
    await loadFeedWorkspaceRecord("ws-1", "k");
    profiles.assistants.mockResolvedValueOnce([]);
    profiles.next.mockRejectedValueOnce(new Error("timeout"));
    expect((await loadFeedWorkspaceRecord("ws-1", "k")).profiles).toEqual([]);
  });

  it("evicts an earlier record when a mixed-version response cannot attest visibility", async () => {
    profiles.next.mockResolvedValue([X]);
    await loadFeedWorkspaceRecord("ws-1", "k");
    profiles.assistants.mockRejectedValueOnce(new SurfaceCacheEvictionError(new Error("unscoped")));
    await expect(loadFeedWorkspaceRecord("ws-1", "k")).rejects.toThrow();
    expect(disk.record).toBeNull();
  });

  it("cannot recover identities from a revoked or expired workspace snapshot", async () => {
    profiles.next.mockResolvedValueOnce([X]);
    await loadFeedWorkspaceRecord("ws-1", "k");
    expireFeedMemberAuthority("ws-1");
    profiles.next.mockRejectedValueOnce(new Error("offline"));
    profiles.assistants.mockRejectedValueOnce(new Error("offline"));
    await expect(loadFeedWorkspaceRecord("ws-1", "k")).rejects.toThrow();
  });

  it("still reports no profiles when nothing was ever known", async () => {
    profiles.next.mockRejectedValueOnce(new Error("timeout"));
    expect((await loadFeedWorkspaceRecord("ws-1", "k-2")).profiles).toEqual([]);
  });

  it("adopts an authoritative empty list (a real disconnect)", async () => {
    profiles.next.mockResolvedValueOnce([X]);
    await loadFeedWorkspaceRecord("ws-1", "k-3");
    profiles.next.mockResolvedValueOnce([]);
    expect((await loadFeedWorkspaceRecord("ws-1", "k-3")).profiles).toEqual([]);
  });

  it("does not resurrect a disconnected profile when the next read fails", async () => {
    profiles.next.mockResolvedValueOnce([X]);
    await loadFeedWorkspaceRecord("ws-1", "k-4");
    await forgetFeedProfile({ workspaceId: "ws-1", key: "k-4", assistantId: "a-1", platform: "twitter" });
    profiles.next.mockRejectedValueOnce(new Error("timeout"));
    expect((await loadFeedWorkspaceRecord("ws-1", "k-4")).profiles).toEqual([]);
  });
});

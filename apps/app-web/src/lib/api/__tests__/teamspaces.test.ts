/**
 * [COMP:app-web/teamspaces-sdk] Teamspaces SDK (app-web).
 * Spec: docs/architecture/features/teamspaces.md.
 */

import { describe, it, expect, expectTypeOf, vi, beforeEach } from "vitest";

vi.mock("@/lib/auth-fetch", () => ({ authFetch: vi.fn() }));

import { authFetch } from "@/lib/auth-fetch";
import {
  listTeamspaces,
  listJoinableTeamspaces,
  joinTeamspace,
  updateTeamspace,
  deleteTeamspace,
  listTeamspaceMembers,
  addTeamspaceMember,
  removeTeamspaceMember,
  TeamspaceApiError,
  type TeamspaceMetadata,
} from "../teamspaces";

const mockAuthFetch = vi.mocked(authFetch);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("[COMP:app-web/teamspaces-sdk] list compatibility", () => {
  it("tolerates a missing `teamspaces` array (older/empty body)", async () => {
    mockAuthFetch.mockResolvedValueOnce(json({}));
    await expect(listTeamspaces("w-1")).resolves.toEqual([]);
  });
});

describe("[COMP:app-web/teamspaces-sdk] owner self-join", () => {
  it("preserves the governing department and joins a standalone space without a caller-supplied user ID", async () => {
    const id = "e7a12c5e-09de-4185-8438-28fc2052bddc";
    const department = { id: "7f249af0-a31b-464f-9b06-0fa4e9e96a8f", name: "Operations" };
    const teamspaces = [{ id, name: "Field notes", department }];
    mockAuthFetch.mockResolvedValueOnce(json({ teamspaces }));
    expect(await listJoinableTeamspaces("workspace")).toEqual(teamspaces);
    expect(mockAuthFetch.mock.calls[0][0]).toMatch(/workspace\/teamspaces\/joinable$/);
    mockAuthFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await joinTeamspace("workspace", id);
    expect(mockAuthFetch.mock.calls[1]).toEqual([expect.stringContaining(`/workspace/teamspaces/${id}/join`), { method: "POST" }]);
  });

  it("rejects an incomplete roster contract instead of treating a space as standalone", async () => {
    mockAuthFetch.mockResolvedValueOnce(json({ teamspaces: [{ id: "e7a12c5e-09de-4185-8438-28fc2052bddc", name: "Field notes" }] }));
    await expect(listJoinableTeamspaces("workspace")).rejects.toThrow();
  });
});

describe("[COMP:app-web/teamspaces-sdk] delete", () => {
  it("DELETEs a teamspace", async () => {
    mockAuthFetch.mockResolvedValueOnce(json({ ok: true }));
    await deleteTeamspace("ts-1");
    const [url, init] = mockAuthFetch.mock.calls[0];
    expect(String(url)).toContain("/api/teamspaces/ts-1");
    expect(init?.method).toBe("DELETE");
  });
});

it("types the PATCH acknowledgement as saved metadata", () => {
  expectTypeOf<Awaited<ReturnType<typeof updateTeamspace>>>().toEqualTypeOf<TeamspaceMetadata>();
});

describe("[COMP:app-web/teamspaces-sdk] members", () => {
  it("lists members and unwraps the envelope", async () => {
    mockAuthFetch.mockResolvedValueOnce(
      json({ members: [{ userId: "u-2", name: "Dana", email: "d@x.io", role: "member", clearance: "internal", addedAt: "2026-07-09T00:00:00Z" }] }),
    );
    const out = await listTeamspaceMembers("ts-1");
    expect(out[0].userId).toBe("u-2");
  });

  it("adds a member (POST userId)", async () => {
    mockAuthFetch.mockResolvedValueOnce(json({ ok: true }, 201));
    await addTeamspaceMember("ts-1", "u-2");
    const [url, init] = mockAuthFetch.mock.calls[0];
    expect(String(url)).toContain("/api/teamspaces/ts-1/members");
    expect(JSON.parse(String(init?.body))).toEqual({ userId: "u-2" });
  });

  it("removes a member by id in the path", async () => {
    mockAuthFetch.mockResolvedValueOnce(json({ ok: true }));
    await removeTeamspaceMember("ts-1", "u-2");
    const [url, init] = mockAuthFetch.mock.calls[0];
    expect(String(url)).toContain("/api/teamspaces/ts-1/members/u-2");
    expect(init?.method).toBe("DELETE");
  });
});

describe("[COMP:app-web/teamspaces-sdk] error mapping", () => {
  it("surfaces the server `{error}` code on a TeamspaceApiError so the modal can map it", async () => {
    mockAuthFetch.mockResolvedValueOnce(json({ error: "member_below_sensitivity" }, 409));
    await expect(updateTeamspace("ts-1", { sensitivity: "confidential" })).rejects.toMatchObject({
      status: 409,
      code: "member_below_sensitivity",
    });
  });

  it("add-member 409 carries `target_clearance_below_sensitivity`", async () => {
    mockAuthFetch.mockResolvedValueOnce(json({ error: "target_clearance_below_sensitivity" }, 409));
    const err = await addTeamspaceMember("ts-1", "u-2").catch((e) => e);
    expect(err).toBeInstanceOf(TeamspaceApiError);
    expect(err.code).toBe("target_clearance_below_sensitivity");
  });

  it("a non-JSON error body yields a null code but still throws", async () => {
    mockAuthFetch.mockResolvedValueOnce(new Response("gateway timeout", { status: 504 }));
    const err = await deleteTeamspace("ts-1").catch((e) => e);
    expect(err).toBeInstanceOf(TeamspaceApiError);
    expect(err.status).toBe(504);
    expect(err.code).toBeNull();
  });
});

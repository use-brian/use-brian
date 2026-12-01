/** [COMP:app-web/context-scope] Stable Team/Project context SDK. */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth-fetch", () => ({ authFetch: vi.fn() }));

import { authFetch } from "@/lib/auth-fetch";
import {
  updateConnectorContext,
  updateContextProject,
} from "../context-scopes";

const mockAuthFetch = vi.mocked(authFetch);

function json(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => vi.resetAllMocks());

describe("[COMP:app-web/context-scope] registry and binding SDK", () => {
  it("updates Project metadata through stable Project ids", async () => {
    mockAuthFetch.mockResolvedValueOnce(json({ project: { id: "project-1", name: "Atlas" } }));
    await updateContextProject("workspace-1", "project-1", { name: "Atlas" });
    const [url, init] = mockAuthFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/workspaces/workspace-1/projects/project-1");
    expect(init.method).toBe("PATCH");
  });

  it("binds a connector exposure without sending raw compartment keys", async () => {
    mockAuthFetch.mockResolvedValueOnce(json({}, 204));
    await updateConnectorContext("workspace-1", "connector-1", {
      contextGroupId: "team-1",
      contextProjectId: "project-1",
    });
    const [, init] = mockAuthFetch.mock.calls[0] as [string, RequestInit];
    expect(String(init.body)).toBe(JSON.stringify({
      contextGroupId: "team-1",
      contextProjectId: "project-1",
    }));
    expect(String(init.body)).not.toContain("team:team-1");
  });
});

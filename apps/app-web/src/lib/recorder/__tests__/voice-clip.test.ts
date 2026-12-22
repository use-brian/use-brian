// @vitest-environment jsdom
/** [COMP:app-web/recorder-engine] The short lane dispatches under one pinned identity. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uploadVoiceClip } from "../voice-clip";

const owner = { viewerId: "viewer", workspaceId: "workspace", apiOrigin: "https://api.test", applicationId: "native" as const };
const { getValidAccessToken, user } = vi.hoisted(() => ({ getValidAccessToken: vi.fn(), user: { id: "viewer" } }));
vi.mock("@/lib/auth-fetch", () => ({ getValidAccessToken }));
vi.mock("@/lib/user", () => ({ getUserInfo: () => user }));
vi.mock("@/lib/runtime-public-config", () => ({ publicRuntimeConfig: () => ({ apiUrl: "https://api.test" }) }));
const token = `test.${btoa(JSON.stringify({ sub: "viewer" }))}.test`;
const file = new File(["sample"], "clip.wav", { type: "audio/wav" });

beforeEach(() => {
  user.id = owner.viewerId;
  getValidAccessToken.mockReset().mockResolvedValue(token);
});
afterEach(() => vi.unstubAllGlobals());

describe("voice upload destination", () => {
  it.each(["session", undefined])("sends only the bound session or workspace (%s)", async session => {
    const request = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ sessionId: "session", files: [{ id: "voice" }] })));
    vi.stubGlobal("fetch", request);
    expect(await uploadVoiceClip(file, session, owner, () => true)).toBe("voice");
    const [url, init] = request.mock.calls[0];
    expect(url).toBe("https://api.test/api/files/upload");
    expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${token}`);
    expect(init.redirect).toBe("error");
    const body = init.body as FormData;
    expect(body.get("sessionId")).toBe(session ?? null);
    expect(body.get("workspaceId")).toBe(session ? null : owner.workspaceId);
    expect(body.get("files")).toBe(file);
  });

  it.each(["refresh", "parse", "viewer", "mismatch", "401"])("does not hand off the clip after %s", async phase => {
    let current = true;
    if (phase === "refresh") getValidAccessToken.mockImplementationOnce(async () => { current = false; return token; });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: phase !== "401", json: async () => {
      if (phase === "parse") current = false;
      if (phase === "viewer") user.id = "other";
      return { sessionId: phase === "mismatch" ? "other" : "session", files: [{ id: "voice" }] };
    } })));
    expect(await uploadVoiceClip(file, "session", owner, () => current)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(phase === "refresh" ? 0 : 1);
    expect(getValidAccessToken).toHaveBeenCalledOnce();
  });
});

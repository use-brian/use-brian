import { describe, it, expect, vi, afterEach } from "vitest";
import { authFetch, selectFreshestAccessToken, getValidAccessToken } from "@/lib/auth-fetch";

// Force the production refresh path (a primary auth origin is configured), so
// the offline guard below is the only thing standing between a stale token and
// a full-page bounce to the primary.
vi.mock("@/lib/primary-auth", () => ({
  primaryAuthUrl: () => "https://usebrian.ai",
  buildPrimaryAuthUrl: () => "https://usebrian.ai",
}));

/**
 * Build a JWT-shaped token whose payload carries `exp` (epoch seconds). Only
 * the middle segment matters to the decoder; header + signature are filler.
 * Standard padded base64 keeps `atob` happy in the node test env.
 */
function tokenWithExp(exp: number): string {
  const payload = Buffer.from(JSON.stringify({ sub: "u", exp })).toString(
    "base64",
  );
  return `h.${payload}.s`;
}

describe("[COMP:app-web/auth-fetch] access_token selection", () => {
  const NOW = 1_780_000_000; // fixed epoch seconds → deterministic exps

  it("returns the single token when only one is present", () => {
    const tok = tokenWithExp(NOW + 3600);
    expect(selectFreshestAccessToken(`access_token=${tok}; user=x`)).toBe(tok);
  });

  it("returns null when no access_token cookie is present", () => {
    expect(selectFreshestAccessToken("user=x; locale=en")).toBeNull();
    expect(selectFreshestAccessToken("")).toBeNull();
  });

  it("prefers the live token over an expired host-only twin (twin LAST)", () => {
    const live = tokenWithExp(NOW + 3600);
    const stale = tokenWithExp(NOW - 3600);
    // Live first, stale last — the old positional "pick last" would wrongly
    // return the stale twin here.
    expect(
      selectFreshestAccessToken(`access_token=${live}; access_token=${stale}`),
    ).toBe(live);
  });

  it("prefers the live token regardless of cookie order (twin FIRST)", () => {
    const live = tokenWithExp(NOW + 3600);
    const stale = tokenWithExp(NOW - 3600);
    expect(
      selectFreshestAccessToken(`access_token=${stale}; access_token=${live}`),
    ).toBe(live);
  });

  it("picks the further-future token between two live tokens", () => {
    const soon = tokenWithExp(NOW + 600);
    const later = tokenWithExp(NOW + 3600);
    expect(
      selectFreshestAccessToken(`access_token=${soon}; access_token=${later}`),
    ).toBe(later);
    expect(
      selectFreshestAccessToken(`access_token=${later}; access_token=${soon}`),
    ).toBe(later);
  });

  it("falls back to the last occurrence when nothing decodes (tie)", () => {
    expect(
      selectFreshestAccessToken("access_token=garbage1; access_token=garbage2"),
    ).toBe("garbage2");
  });
});

describe("[COMP:app-web/auth-fetch] offline refresh guard", () => {
  const NOW_SEC = Math.floor(Date.now() / 1000);
  const expiredToken = tokenWithExp(NOW_SEC - 3600); // stale → forces a refresh

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("offline: does NOT navigate to the primary — returns the current token (no logout)", async () => {
    const location = { href: "https://app.usebrian.ai/w/1", origin: "https://app.usebrian.ai" };
    vi.stubGlobal("window", { location });
    vi.stubGlobal("document", { cookie: `access_token=${expiredToken}` });
    vi.stubGlobal("navigator", { onLine: false });

    const token = await getValidAccessToken();

    // The stale cookie token comes back as-is, and crucially the prod bounce did
    // NOT fire (href unchanged) — so the desktop shell never intercepts a failed
    // refresh and never bounces the user to sign-in. This is the offline→logout fix.
    expect(token).toBe(expiredToken);
    expect(location.href).toBe("https://app.usebrian.ai/w/1");
  });

  it("online: a stale token triggers the primary refresh-and-return bounce (unchanged prod behavior)", async () => {
    const location = { href: "https://app.usebrian.ai/w/1", origin: "https://app.usebrian.ai" };
    vi.stubGlobal("window", { location });
    vi.stubGlobal("document", { cookie: `access_token=${expiredToken}` });
    vi.stubGlobal("navigator", { onLine: true });

    await getValidAccessToken();

    expect(location.href).toContain("/api/auth/refresh-and-return");
  });
});

describe("[COMP:app-web/auth-fetch] deployment-gateway credentials", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("includes cookies on API requests from a local-target Electron shell", async () => {
    const token = tokenWithExp(Math.floor(Date.now() / 1000) + 3600);
    vi.stubGlobal("window", {
      location: { href: "https://brain.example/w/1", origin: "https://brain.example" },
      sidanclawDesktop: { signIn: () => {}, gatewayCredentials: true },
    });
    vi.stubGlobal("document", { cookie: `access_token=${token}` });
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await authFetch("https://api.brain.example/api/workspaces");

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: "include" });
  });
});


describe("[COMP:app-web/auth-fetch] shared session recovery", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const native = (refresh: unknown) => {
    const token = tokenWithExp(Math.floor(Date.now() / 1000) + 3600);
    const signIn = vi.fn(), showAccounts = vi.fn();
    vi.stubGlobal("window", { location: { origin: "https://app.example.com", pathname: "/w/one/chat", search: "", hash: "" },
      usebrianDesktop: { getAccessToken: () => token, getRefreshToken: () => "synthetic-refresh", refreshTokens: vi.fn().mockResolvedValue(refresh), signIn, showAccounts },
    });
    return { signIn, showAccounts };
  };
  it.each([true, false])("does not report a pending browser refresh as rejection (has token: %s)", async hasToken => {
    const { subscribeSessionEvents } = await import("../session-events");
    const { AuthRefreshUnavailableError } = await import("../auth-fetch");
    const location = { href: "https://app.example.com/w/one", origin: "https://app.example.com", pathname: "/w/one", search: "", hash: "" };
    vi.stubGlobal("window", { location }); vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("document", { cookie: hasToken ? `access_token=${tokenWithExp(1)}` : "" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    const events = vi.fn(); const stop = subscribeSessionEvents(events);
    try {
      await expect(authFetch("https://api.example.com/api/workspaces")).rejects.toBeInstanceOf(AuthRefreshUnavailableError);
      expect(events).not.toHaveBeenCalled(); expect(location.href).toContain("refresh-and-return");
    } finally { stop(); }
  });
  it("does not replay an owned prompt or key with another viewer's refreshed token", async () => {
    const other = `h.${btoa(JSON.stringify({ sub: "other" }))}.s`;
    native({ kind: "ok", tokens: { accessToken: other, refreshToken: "rotated" } });
    const user = await import("@/lib/user");
    const current = vi.spyOn(user, "getUserInfo").mockReturnValue({ id: "u", name: "User", email: "user@example.test" });
    const network = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", network);
    try {
      const post = (id: string) => authFetch("https://api.example.com/api/chat", { method: "POST", body: "private" }, id);
      expect((await post("other")).status).toBe(403);
      expect(network).not.toHaveBeenCalled();
      expect((await post("u")).status).toBe(403);
      expect(network).toHaveBeenCalledOnce();
    } finally { current.mockRestore(); }
  });
  it("joins the app recovery flow after the retry is also rejected, without starting OAuth", async () => {
    const { subscribeSessionEvents } = await import("../session-events");
    const bridge = native({ kind: "ok", tokens: { accessToken: tokenWithExp(Math.floor(Date.now()/1000)+3600), refreshToken: "rotated" } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    const events = vi.fn(); const stop = subscribeSessionEvents(events);
    try {
      expect((await authFetch("https://api.example.com/api/workspaces")).status).toBe(401);
      expect(events).toHaveBeenCalledOnce(); expect(bridge.signIn).not.toHaveBeenCalled(); expect(bridge.showAccounts).not.toHaveBeenCalled();
    } finally { stop(); }
  });
  it("does not turn transient refresh failure into a signed-out session", async () => {
    const { subscribeSessionEvents } = await import("../session-events");
    const { AuthRefreshUnavailableError } = await import("../auth-fetch");
    const bridge = native({ kind: "transient" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    const events = vi.fn(); const stop = subscribeSessionEvents(events);
    try {
      await expect(authFetch("https://api.example.com/api/workspaces")).rejects.toBeInstanceOf(AuthRefreshUnavailableError);
      expect(events).not.toHaveBeenCalled(); expect(bridge.signIn).not.toHaveBeenCalled();
    } finally { stop(); }
  });
});

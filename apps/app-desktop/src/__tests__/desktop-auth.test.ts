import { readFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import { parseDesktopConfig } from "../target-store.js";

import {
  deriveChallenge,
  generatePkcePair,
  buildDesktopAuthStartUrl,
  buildLoopbackRedirectUri,
  buildSignedInPageUrl,
  generateStateNonce,
  parseAuthCallback,
  parseLoopbackCallback,
  exchangeCode,
  mintLocalDesktopSession,
  isSameLocalServerOrigin,
  refreshLocalDesktopSession,
  refreshSession,
  jwtExpSeconds,
  shouldRefreshSession,
  SESSION_REFRESH_MARGIN_SECONDS,
  buildSessionCookies,
  serializePendingVerifier,
  parsePendingVerifier,
  PENDING_VERIFIER_TTL_MS,
  type DesktopSession,
  type AuthDestinationBinding,
} from "../desktop-auth.js";

/** A structurally-valid unsigned JWT carrying the given `exp`. */
function jwtWithExp(exp: number): string {
  const b64 = (obj: object) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "u1", exp })}.sig`;
}

describe("[COMP:app-desktop/desktop-auth] PKCE", () => {
  it("derives the S256 challenge matching the RFC 7636 appendix B vector", () => {
    // RFC 7636 §appendix B.
    expect(deriveChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("generates a verifier whose challenge round-trips", () => {
    const { verifier, challenge } = generatePkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(challenge).toBe(deriveChallenge(verifier));
  });
});

describe("[COMP:app-desktop/desktop-auth] pending-verifier persistence", () => {
  it("round-trips a fresh verifier", () => {
    const raw = serializePendingVerifier("verifier-abc_123", 1_000);
    expect(parsePendingVerifier(raw, 1_000)).toEqual({
      verifier: "verifier-abc_123",
      addAccount: false,
    });
    expect(parsePendingVerifier(raw, 1_000 + 60_000)).toEqual({
      verifier: "verifier-abc_123",
      addAccount: false,
    });
  });

  it("round-trips the add-account intent across the persisted blob", () => {
    const raw = serializePendingVerifier("verifier-abc_123", 1_000, true);
    expect(parsePendingVerifier(raw, 1_000)).toEqual({
      verifier: "verifier-abc_123",
      addAccount: true,
    });
  });

  it("rejects a stale verifier past the TTL", () => {
    const raw = serializePendingVerifier("v".repeat(43), 0);
    expect(parsePendingVerifier(raw, PENDING_VERIFIER_TTL_MS + 1)).toBeNull();
  });

  it("rejects a backwards clock, bad JSON, and a malformed shape", () => {
    expect(parsePendingVerifier(serializePendingVerifier("v".repeat(43), 10_000), 0)).toBeNull();
    expect(parsePendingVerifier("not json", 0)).toBeNull();
    expect(parsePendingVerifier(JSON.stringify({ verifier: "has space", createdAt: 0 }), 0)).toBeNull();
    expect(parsePendingVerifier(JSON.stringify({ createdAt: 0 }), 0)).toBeNull();
  });
  const destination: AuthDestinationBinding = {
    source: { kind: "cloud", appUrl: "https://app.usebrian.ai", apiUrl: "https://api.usebrian.ai", auth: "pkce" },
    target: { kind: "local", appUrl: "https://brain.example.com", apiUrl: "https://api.brain.example.com", auth: "pkce",
      publicConfig: parseDesktopConfig({ apiUrl: "https://api.brain.example.com", edition: "outpost", primaryAuthUrl: "https://auth.example.com" })!.publicConfig },
  };
  it("round-trips only the validated destination and its source binding under the existing TTL", () => {
    const raw = serializePendingVerifier("verifier-abc_123", 1000, false, undefined, destination);
    expect(parsePendingVerifier(raw, 1001)).toEqual({ verifier: "verifier-abc_123", addAccount: false, destination });
    expect(parsePendingVerifier(raw, 1000 + PENDING_VERIFIER_TTL_MS + 1)).toBeNull();
    expect(JSON.parse(raw)).not.toHaveProperty("accessToken");
  });
  it.each([
    (value: Record<string, any>) => { value.source.kind = "unknown"; },
    (value: Record<string, any>) => { value.source.apiUrl = "file:///tmp/api"; },
    (value: Record<string, any>) => { value.target.auth = "local-session"; },
    (value: Record<string, any>) => { value.target.apiUrl = "https://api.usebrian.ai"; },
    (value: Record<string, any>) => { value.target.appUrl = "https://user:password@brain.example.com"; },
    (value: Record<string, any>) => { value.target.apiUrl += "?forward=elsewhere"; },
    (value: Record<string, any>) => { value.target.publicConfig.apiUrl = "https://other.example.com"; },
    (value: Record<string, any>) => { value.target.publicConfig.edition = "oss"; },
    (value: Record<string, any>) => { value.target.publicConfig.accessToken = "not-public-config"; },
    (value: Record<string, any>) => { value.target.publicConfig.pageLinkHandoffVersion = 2; },
    (value: Record<string, any>) => { value.target.extra = true; },
    (value: Record<string, any>) => { value.unrecognized = true; },
  ])("rejects malformed or expanded persisted destination metadata (%#)", mutate => {
    const raw = JSON.parse(serializePendingVerifier("verifier-abc_123", 1000, false, undefined, destination));
    mutate(raw.destination);
    expect(parsePendingVerifier(JSON.stringify(raw), 1001)).toBeNull();
  });
  it("does not carry a source workspace return route into a different deployment", () => {
    const raw = serializePendingVerifier("verifier-abc_123", 1000, false,
      { appUrl: destination.source.appUrl, apiUrl: destination.source.apiUrl, route: "/w/fictional-workspace" }, destination);
    expect(parsePendingVerifier(raw, 1001)).toBeNull();
  });
});

describe("[COMP:app-desktop/desktop-auth] buildDesktopAuthStartUrl", () => {
  it("points at the canvas bridge with the encoded challenge", () => {
    expect(buildDesktopAuthStartUrl("https://app.usebrian.ai", "abc-123")).toBe(
      "https://app.usebrian.ai/desktop/auth?challenge=abc-123",
    );
  });

  it("threads the loopback redirect + state when given", () => {
    const out = new URL(
      buildDesktopAuthStartUrl("https://app.usebrian.ai", "abc-123", {
        redirectUri: "http://127.0.0.1:54321/cb",
        state: "nonce-xyz",
      }),
    );
    expect(out.pathname).toBe("/desktop/auth");
    expect(out.searchParams.get("challenge")).toBe("abc-123");
    expect(out.searchParams.get("redirect")).toBe("http://127.0.0.1:54321/cb");
    expect(out.searchParams.get("state")).toBe("nonce-xyz");
  });

  it("sets addAccount=1 for an add-account sign-in, and omits it otherwise", () => {
    const add = new URL(
      buildDesktopAuthStartUrl("https://app.usebrian.ai", "abc-123", { addAccount: true }),
    );
    expect(add.searchParams.get("addAccount")).toBe("1");
    const plain = new URL(buildDesktopAuthStartUrl("https://app.usebrian.ai", "abc-123"));
    expect(plain.searchParams.has("addAccount")).toBe(false);
  });
});

describe("[COMP:app-desktop/desktop-auth] loopback redirect", () => {
  it("builds the 127.0.0.1 redirect URI for a port", () => {
    expect(buildLoopbackRedirectUri(54321)).toBe("http://127.0.0.1:54321/cb");
  });

  it("generates a base64url state nonce", () => {
    expect(generateStateNonce()).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(generateStateNonce()).not.toBe(generateStateNonce());
  });

  it("extracts a code from a /cb request when the state matches", () => {
    expect(parseLoopbackCallback("/cb?code=xyz&state=abc", "abc")).toEqual({
      kind: "code",
      code: "xyz",
    });
  });

  it("extracts an error from a /cb request", () => {
    expect(parseLoopbackCallback("/cb?error=mint_failed&state=abc", "abc")).toEqual({
      kind: "error",
      error: "mint_failed",
    });
  });

  it("reports no_code for /cb with neither code nor error", () => {
    expect(parseLoopbackCallback("/cb?state=abc", "abc")).toEqual({
      kind: "error",
      error: "no_code",
    });
  });

  it("rejects a mismatched or missing state (CSRF guard) by returning null", () => {
    expect(parseLoopbackCallback("/cb?code=xyz&state=wrong", "abc")).toBeNull();
    expect(parseLoopbackCallback("/cb?code=xyz", "abc")).toBeNull();
  });

  it("ignores non-/cb paths (e.g. favicon) so the server stays open", () => {
    expect(parseLoopbackCallback("/favicon.ico", "abc")).toBeNull();
    expect(parseLoopbackCallback("/", "abc")).toBeNull();
  });

  it("skips the state check when none was issued (scheme-fallback shape)", () => {
    expect(parseLoopbackCallback("/cb?code=xyz", null)).toEqual({ kind: "code", code: "xyz" });
  });
});

describe("[COMP:app-desktop/desktop-auth] buildSignedInPageUrl", () => {
  it("points at the canvas /desktop/signed-in page on success", () => {
    expect(buildSignedInPageUrl("https://app.usebrian.ai")).toBe(
      "https://app.usebrian.ai/desktop/signed-in",
    );
  });

  it("adds the error status when sign-in did not complete", () => {
    expect(buildSignedInPageUrl("http://localhost:3003", { error: true })).toBe(
      "http://localhost:3003/desktop/signed-in?status=error",
    );
  });
});

describe("[COMP:app-desktop/desktop-auth] parseAuthCallback", () => {
  it("extracts a code", () => {
    expect(parseAuthCallback("usebrian://auth?code=xyz", "usebrian")).toEqual({
      kind: "code",
      code: "xyz",
    });
  });

  it("extracts an error", () => {
    expect(parseAuthCallback("usebrian://auth?error=mint_failed", "usebrian")).toEqual({
      kind: "error",
      error: "mint_failed",
    });
  });

  it("reports no_code when neither is present", () => {
    expect(parseAuthCallback("usebrian://auth", "usebrian")).toEqual({
      kind: "error",
      error: "no_code",
    });
  });

  it("returns null for non-auth links and other schemes (so deep-link routing wins)", () => {
    expect(parseAuthCallback("usebrian://open?path=/w/x", "usebrian")).toBeNull();
    expect(parseAuthCallback("usebrian://capture", "usebrian")).toBeNull();
    expect(parseAuthCallback("https://app.usebrian.ai/x", "usebrian")).toBeNull();
    expect(parseAuthCallback("not a url", "usebrian")).toBeNull();
  });
});

describe("[COMP:app-desktop/desktop-auth] exchangeCode", () => {
  const session: DesktopSession = {
    accessToken: "at",
    refreshToken: "rt",
    accessTokenExpiresIn: 3600,
    refreshTokenExpiresIn: 2592000,
    user: {
      id: "u1",
      name: "A",
      email: "a@b.com",
      avatarUrl: "https://cdn.example/avatar.png",
      plan: "pro",
    },
  };

  it("POSTs code + verifier to the exchange endpoint and returns the session", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => session,
    });
    const result = await exchangeCode("https://api.usebrian.ai", "code1", "verifier1", fetchImpl);
    expect(result).toEqual(session);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://api.usebrian.ai/auth/desktop/exchange");
    expect(JSON.parse(init.body)).toEqual({ code: "code1", verifier: "verifier1" });
  });

  it.each([
    { id: "member", name: null, email: "member@example.test" },
    { id: "member", name: "Member", email: null },
    { id: "member", name: null, email: null },
  ])("carries the admitted ID through PKCE exchange and refresh with optional profile fields", async (profile) => {
    const response = { ...session, user: profile };
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => response });
    const user = { ...profile, name: profile.name ?? "", email: profile.email ?? "" };
    expect((await exchangeCode("https://api.example.test", "code", "verifier", fetch)).user).toEqual(user);
    expect((await refreshSession("https://api.example.test", "refresh", fetch))?.user).toEqual(user);
  });

  it.each(["", "   ", 42])("rejects a present profile with an invalid ID %j", async id => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ...session, user: { id, name: null, email: null } }) });
    await expect(exchangeCode("https://api.example.test", "code", "verifier", fetch)).rejects.toThrow();
    await expect(refreshSession("https://api.example.test", "refresh", fetch)).rejects.toThrow();
  });

  it("throws on a non-OK response", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 400, json: async () => ({}) });
    await expect(exchangeCode("https://api.usebrian.ai", "c", "v", fetchImpl)).rejects.toThrow(/400/);
  });
});

describe("[COMP:app-desktop/desktop-auth] app-origin local-owner session", () => {
  const appUrl = "https://brain.example.com";
  const accessToken = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
  const refreshToken = jwtWithExp(Math.floor(Date.now() / 1000) + 2592000);
  const cookies = [
    { name: "access_token", value: accessToken },
    { name: "refresh_token", value: refreshToken },
    { name: "user", value: encodeURIComponent(JSON.stringify({ id: "local-owner", name: "You", email: "owner@local" })) },
  ];
  const minted = { status: 307, location: `${appUrl}/`, contentType: null, body: "", cookies };
  const refreshed = { status: 200, location: null, contentType: "application/json; charset=utf-8", body: JSON.stringify({ accessToken }), cookies };

  it("mints through the app owner gate without calling the publicly blocked API", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(minted);
    expect(await mintLocalDesktopSession(appUrl, fetchImpl)).toMatchObject({ accessToken, refreshToken, user: { id: "local-owner" } });
    expect(fetchImpl).toHaveBeenCalledWith(`${appUrl}/api/auth/local-session`, expect.objectContaining({ method: "GET", redirect: "manual", credentials: "include" }));
  });
  it.each([
    { ...minted, status: 403 },
    { ...minted, status: 200 },
    { ...minted, location: "https://gateway.example.com/login" },
    { ...minted, location: `${appUrl}/login?error=local_session_failed` },
    { ...minted, cookies: [] },
    { ...minted, cookies: cookies.filter((cookie) => cookie.name !== "user") },
    { ...minted, cookies: cookies.map((cookie) => cookie.name === "access_token" ? { ...cookie, value: jwtWithExp(1) } : cookie) },
  ])("rejects owner denial, gateway navigation, and missing or stale cookies", async (response) => {
    await expect(mintLocalDesktopSession(appUrl, vi.fn().mockResolvedValue(response))).rejects.toThrow();
  });
  // Regression M5D-3: the route redirects to its configured APP_URL origin, so
  // a loopback server addressed by another loopback name answers with that name.
  it.each([
    ["http://127.0.0.1:3313", "http://localhost:3313/"],
    ["http://localhost:3313", "http://127.0.0.1:3313/w/workspace"],
    ["http://[::1]:3313", "http://localhost:3313/"],
  ])("accepts a loopback alias of the same local server (%s redirected to %s)", async (target, location) => {
    const fetchImpl = vi.fn().mockResolvedValue({ ...minted, location });
    expect(await mintLocalDesktopSession(target, fetchImpl)).toMatchObject({ accessToken, user: { id: "local-owner" } });
    expect(fetchImpl).toHaveBeenCalledWith(`${target}/api/auth/local-session`, expect.anything());
  });
  it.each([
    ["http://127.0.0.1:3313", "http://localhost:3314/"],
    ["http://127.0.0.1:3313", "https://localhost:3313/"],
    ["http://127.0.0.1:3313", "http://brain.example.com:3313/"],
    ["http://192.0.2.10:3313", "http://localhost:3313/"],
    ["http://127.0.0.1:3313", "http://localhost:3313/login"],
  ])("rejects a redirect that is not the same local server (%s redirected to %s)", async (target, location) => {
    await expect(mintLocalDesktopSession(target, vi.fn().mockResolvedValue({ ...minted, location }))).rejects.toThrow();
  });
  it("treats only same-scheme, same-port loopback names as one origin", () => {
    const same = (a: string, b: string) => isSameLocalServerOrigin(new URL(a), new URL(b));
    expect(same("https://brain.example.com/x", "https://brain.example.com")).toBe(true);
    expect(same("http://localhost:3313/", "http://127.0.0.1:3313")).toBe(true);
    expect(same("http://localhost/", "http://127.0.0.1")).toBe(true);
    expect(same("http://localhost:3313/", "http://127.0.0.1:80")).toBe(false);
    expect(same("http://brain.example.com/", "http://127.0.0.1")).toBe(false);
    expect(same("http://127.0.0.2:3313/", "http://127.0.0.1:3313")).toBe(false);
  });
  it("refreshes using the existing app cookie bridge", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(refreshed);
    expect(await refreshLocalDesktopSession(appUrl, fetchImpl)).toMatchObject({ accessToken, refreshToken });
    expect(fetchImpl).toHaveBeenCalledWith(`${appUrl}/api/auth/refresh`, expect.objectContaining({ method: "POST", credentials: "include", redirect: "manual" }));
  });
  it.each(["refresh_rejected", "no_refresh_token"])("recognizes definitive app rejection %s", async (error) => {
    expect(await refreshLocalDesktopSession(appUrl, vi.fn().mockResolvedValue({ ...refreshed, status: 401, body: JSON.stringify({ error }), cookies: [] }))).toBeNull();
  });
  it.each([
    { ...refreshed, status: 403, body: "Access denied", contentType: "text/html" },
    { ...refreshed, status: 401, body: "Access denied", contentType: "text/html" },
    { ...refreshed, status: 503, body: JSON.stringify({ error: "refresh_rejected" }) },
    { ...refreshed, cookies: [] },
    { ...refreshed, body: JSON.stringify({ accessToken: "different-response" }) },
    { ...refreshed, status: 307, location: "https://gateway.example.com/login" },
  ])("preserves saved credentials on transient or malformed refresh responses", async (response) => {
    await expect(refreshLocalDesktopSession(appUrl, vi.fn().mockResolvedValue(response))).rejects.toThrow();
  });
});

describe("[COMP:app-desktop/desktop-auth] session keep-alive decision", () => {
  it("decodes a JWT exp and returns 0 for garbage", () => {
    expect(jwtExpSeconds(jwtWithExp(12345))).toBe(12345);
    expect(jwtExpSeconds("not.a.jwt")).toBe(0);
    expect(jwtExpSeconds("")).toBe(0);
  });

  it("refreshes when the token is missing or unparseable", () => {
    expect(shouldRefreshSession(null, 1000)).toBe(true);
    expect(shouldRefreshSession("garbage", 1000)).toBe(true);
  });

  it("refreshes inside the margin, not outside it", () => {
    const now = 10_000;
    expect(shouldRefreshSession(jwtWithExp(now + SESSION_REFRESH_MARGIN_SECONDS + 1), now)).toBe(false);
    expect(shouldRefreshSession(jwtWithExp(now + SESSION_REFRESH_MARGIN_SECONDS), now)).toBe(true);
    expect(shouldRefreshSession(jwtWithExp(now - 1), now)).toBe(true); // already expired
  });

  it("finishes the launch refresh before loading the first app window", () => {
    const source = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
    expect(source).toMatch(
      /await startSessionKeepalive\(\);[\s\S]*mainWindow = createWindow\(\);/,
    );
  });
});

describe("[COMP:app-desktop/desktop-auth] refreshSession", () => {
  const session: DesktopSession = {
    accessToken: "at2",
    refreshToken: "rt2",
    accessTokenExpiresIn: 3600,
    refreshTokenExpiresIn: 2592000,
  };

  it("POSTs the refresh token and returns the rotated session", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => session });
    const result = await refreshSession("https://api.usebrian.ai", "rt1", fetchImpl);
    expect(result).toEqual(session);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://api.usebrian.ai/auth/refresh");
    expect(JSON.parse(init.body)).toEqual({ refreshToken: "rt1" });
  });

  it("returns null on a definitive rejection (dead refresh token)", async () => {
    for (const status of [400, 401]) {
      const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status, json: async () => ({}) });
      expect(await refreshSession("https://api.usebrian.ai", "rt1", fetchImpl)).toBeNull();
    }
  });

  it("throws on a transient failure (5xx / network) so callers retry", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });
    await expect(refreshSession("https://api.usebrian.ai", "rt1", fetchImpl)).rejects.toThrow(/503/);
    const fetchDown = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(refreshSession("https://api.usebrian.ai", "rt1", fetchDown)).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe("[COMP:app-desktop/desktop-auth] buildSessionCookies", () => {
  const session: DesktopSession = {
    accessToken: "at",
    refreshToken: "rt",
    accessTokenExpiresIn: 3600,
    refreshTokenExpiresIn: 2592000,
    user: {
      id: "u1",
      name: "A",
      email: "a@b.com",
      avatarUrl: "https://cdn.example/avatar.png",
      plan: "pro",
    },
  };

  it("mirrors the web's three cookies with the right flags + expiries", () => {
    const cookies = buildSessionCookies("https://app.usebrian.ai", session, 1000);
    const byName = Object.fromEntries(cookies.map((c) => [c.name, c]));

    expect(byName.access_token).toMatchObject({
      value: "at",
      httpOnly: false,
      secure: true,
      sameSite: "lax",
      expirationDate: 1000 + 3600,
    });
    expect(byName.refresh_token).toMatchObject({
      value: "rt",
      httpOnly: true,
      expirationDate: 1000 + 2592000,
    });
    expect(JSON.parse(byName.user.value)).toMatchObject({
      id: "u1",
      email: "a@b.com",
      avatarUrl: "https://cdn.example/avatar.png",
      plan: "pro",
      effectivePlan: "pro",
    });
    expect(byName.user.httpOnly).toBe(false);
  });

  it("marks cookies insecure for an http (dev) canvas URL", () => {
    const cookies = buildSessionCookies("http://localhost:3003", session, 0);
    expect(cookies.every((c) => c.secure === false)).toBe(true);
  });
});


describe("[COMP:app-desktop/desktop-auth] return intent isolation", () => {
  it("preserves a bounded destination and identity across the cold-start verifier", async () => {
    const { parseAuthReturnIntent, serializePendingVerifier, parsePendingVerifier } = await import("../desktop-auth.js");
    const intent = { appUrl: "https://app.example.com", apiUrl: "https://api.example.com", route: "/w/one/chat?thread=two", userId: "user-one" };
    expect(parseAuthReturnIntent(intent)).toEqual(intent);
    expect(parsePendingVerifier(serializePendingVerifier("verifier", 100, false, intent), 101)).toMatchObject({ intent });
  });
  it.each(["//outside.example/path", "/\\outside.example/path", "/login", "/accounts", "/w/one\n"])("rejects unsafe return %j", async route => {
    const { parseAuthReturnIntent } = await import("../desktop-auth.js");
    expect(parseAuthReturnIntent({ appUrl: "https://app.example.com", apiUrl: "https://api.example.com", route })).toBeUndefined();
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { serializeOidcTransaction } from "@/lib/oidc-transaction";

const ISSUER = "https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client";
const BRIDGE = "b".repeat(32);

vi.mock("@/lib/oidc", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/oidc")>(),
  discoverOidc: vi.fn().mockResolvedValue({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorization`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks` }),
  exchangeOidcCode: vi.fn().mockResolvedValue("id-token"),
  verifyOidcIdentity: vi.fn().mockResolvedValue({
    issuer: ISSUER,
    subject: "subject",
    email: "admin@example.com",
    emailVerified: true,
  }),
}));

function configure() {
  vi.stubEnv("OUTPOST_AUTH_OIDC_ENABLED", "true");
  vi.stubEnv("OUTPOST_OIDC_ISSUER_URL", ISSUER);
  vi.stubEnv("OUTPOST_OIDC_CLIENT_ID", "client");
  vi.stubEnv("OUTPOST_OIDC_CLIENT_SECRET", "secret");
  vi.stubEnv("OUTPOST_OIDC_PROVIDER_NAME", "Cloudflare Access");
  vi.stubEnv("OUTPOST_AUTH_BRIDGE_SECRET", BRIDGE);
}

function callbackRequest(code = "code", selectAccount = false, next = "http://localhost:3003/w/one") {
  const transaction = serializeOidcTransaction({
    state: "s".repeat(43),
    nonce: "n".repeat(43),
    verifier: "v".repeat(64),
    createdAt: Date.now(),
    next,
    selectAccount,
  }, BRIDGE);
  return new Request(`http://localhost:3005/api/auth/oidc/callback?code=${code}&state=${"s".repeat(43)}`, {
    headers: { Cookie: `brian_oidc_tx=${transaction}` },
  });
}

function longReturnUrl() {
  const thisRequest = "http://localhost:3003/oauth/authorize?application=app&service=1&req=";
  return thisRequest + "r".repeat(8192 - thisRequest.length);
}

async function startFlow(next: string) {
  const { GET } = await import("../start/route");
  const start = new URL("/api/auth/oidc/start", "http://localhost:3005");
  start.searchParams.set("addAccount", "1");
  start.searchParams.set("next", next);
  const response = await GET(new Request(start));
  const target = new URL(response.headers.get("location")!);
  expect(target.origin + target.pathname).toBe(`${ISSUER}/authorization`);
  expect(target.searchParams.get("prompt")).toBe("select_account");
  const state = target.searchParams.get("state")!;
  return {
    cookies: response.headers.getSetCookie(),
    callback(cookies: string[]) {
      return new Request(`http://localhost:3005/api/auth/oidc/callback?code=code&state=${state}`, {
        headers: { Cookie: cookies.map(cookie => cookie.split(";", 1)[0]).join("; ") },
      });
    },
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("[COMP:app/outpost-auth] OIDC callback", () => {
  it("installs the Brian session and clears provider transaction state", async () => {
    configure();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      accessToken: "access",
      refreshToken: "refresh",
      user: { id: "u1", name: "Admin", email: "admin@example.com" },
    }), { status: 200, headers: { "Content-Type": "application/json" } })));
    const { GET } = await import("./route");
    const response = await GET(callbackRequest());
    const cookies = response.headers.getSetCookie().join("\n");
    expect(response.headers.get("location")).toBe("http://localhost:3003/w/one");
    expect(cookies).toContain("access_token=access");
    expect(cookies).toContain("refresh_token=refresh");
    expect(cookies).toContain("brian_oidc_tx=;");
  });

  it("retains the signed application request at account selection and session installation", async () => {
    configure();
    const bridge = vi.fn().mockResolvedValue(Response.json({
      accessToken: "access", refreshToken: "refresh", user: { id: "u2", name: "Member", email: "member@example.test" },
    }));
    vi.stubGlobal("fetch", bridge);
    const next = "http://localhost:3003/oauth/authorize?application=app&req=signed-request&service=1";
    const { GET } = await import("./route");
    const response = await GET(callbackRequest("code", true, next));
    expect(bridge.mock.calls[0][1].headers["X-UseBrian-Application-Request"]).toBe("signed-request");
    expect(response.headers.get("location")).toBe(next);
  });

  it.each([
    { label: "single cookie", next: "http://localhost:3003/oauth/authorize?application=app&req=short" },
    { label: "chunked at the full consent return limit", next: longReturnUrl() },
  ])("round-trips consent from start to callback ($label)", async ({ label, next }) => {
    configure();
    const bridge = vi.fn().mockResolvedValue(Response.json({
      accessToken: "access", refreshToken: "refresh", user: { id: "u2", name: "Member", email: "member@example.test" },
    }));
    vi.stubGlobal("fetch", bridge);
    const flow = await startFlow(next);
    if (label === "single cookie") expect(flow.cookies).toHaveLength(1);
    else {
      expect(flow.cookies.length).toBeGreaterThan(2);
      expect(flow.cookies.length).toBeLessThanOrEqual(5);
      expect(flow.cookies.slice(1).every(cookie => cookie.includes("Path=/api/auth/oidc/callback"))).toBe(true);
    }
    expect(flow.cookies.every(cookie => cookie.length < 4096 && cookie.includes("HttpOnly") && cookie.includes("SameSite=lax"))).toBe(true);

    const { GET } = await import("./route");
    const response = await GET(flow.callback(flow.cookies));
    expect(bridge.mock.calls[0][1].headers["X-UseBrian-Application-Request"]).toBe(new URL(next).searchParams.get("req"));
    expect(response.headers.get("location")).toBe(next);
    const cleared = response.headers.getSetCookie().filter(cookie => cookie.startsWith("brian_oidc_tx"));
    expect(cleared).toHaveLength(5);
    expect(cleared.every(cookie => cookie.includes("Max-Age=0"))).toBe(true);
  });

  it.each(["mixed", "missing"] as const)("rejects %s transaction chunks without calling the provider or bridge", async mode => {
    configure();
    const bridge = vi.fn();
    vi.stubGlobal("fetch", bridge);
    const first = await startFlow(longReturnUrl());
    const second = await startFlow(longReturnUrl());
    const firstChunk = (cookie: string) => cookie.startsWith("brian_oidc_tx_1=");
    const otherChunk = second.cookies.find(firstChunk)!;
    const cookies = mode === "missing"
      ? first.cookies.filter(cookie => !firstChunk(cookie))
      : first.cookies.map(cookie => firstChunk(cookie) ? otherChunk : cookie);
    const { exchangeOidcCode } = await import("@/lib/oidc");
    vi.mocked(exchangeOidcCode).mockClear();

    const { GET } = await import("./route");
    const response = await GET(first.callback(cookies));
    const retry = new URL(response.headers.get("location")!);
    expect(retry.origin + retry.pathname).toBe("http://localhost:3005/login");
    expect(retry.searchParams.get("error")).toBe("oidc_failed");
    expect(retry.searchParams.has("next")).toBe(false);
    expect(vi.mocked(exchangeOidcCode)).not.toHaveBeenCalled();
    expect(bridge).not.toHaveBeenCalled();
    const cleared = response.headers.getSetCookie();
    expect(cleared).toHaveLength(5);
    expect(cleared.every(cookie => cookie.includes("Max-Age=0"))).toBe(true);
  });

  it("accepts Microsoft Entra authorization codes longer than 2 KiB", async () => {
    configure();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      accessToken: "access",
      refreshToken: "refresh",
      user: { id: "u1", name: "Admin", email: "admin@example.com" },
    }), { status: 200, headers: { "Content-Type": "application/json" } })));
    const { GET } = await import("./route");
    const response = await GET(callbackRequest("c".repeat(2300)));
    expect(response.headers.get("location")).toBe("http://localhost:3003/w/one");
  });

  it.each([
    { label: "single cookie", next: "http://localhost:3003/w/one" },
    { label: "chunked", next: longReturnUrl() },
  ])("preserves the validated retry after an admission rejection ($label)", async ({ next }) => {
    configure();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "email_enrollment_required" }), { status: 403 })));
    const { GET } = await import("./route");
    const flow = await startFlow(next);
    const response = await GET(flow.callback(flow.cookies));
    const retry = new URL(response.headers.get("location")!);
    expect(retry.searchParams.get("error")).toBe("enrollment_required");
    expect(retry.searchParams.get("addAccount")).toBe("1");
    expect(retry.searchParams.get("next")).toBe(next);
    expect(response.headers.getSetCookie().join("\n")).not.toContain("access_token=");
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const ISSUER = "https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client";

function configure() {
  vi.stubEnv("OUTPOST_AUTH_OIDC_ENABLED", "true");
  vi.stubEnv("OUTPOST_OIDC_ISSUER_URL", ISSUER);
  vi.stubEnv("OUTPOST_OIDC_CLIENT_ID", "client");
  vi.stubEnv("OUTPOST_OIDC_CLIENT_SECRET", "secret");
  vi.stubEnv("OUTPOST_OIDC_PROVIDER_NAME", "Cloudflare Access");
  vi.stubEnv("OUTPOST_AUTH_BRIDGE_SECRET", "b".repeat(32));
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("[COMP:app/outpost-auth] OIDC start", () => {
  it.each([false, true])("redirects with PKCE and prompts for an account only on explicit switch (%s)", async selectAccount => {
    configure();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorization`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
    }), { status: 200, headers: { "Content-Type": "application/json" } })));

    const start = new URL("/api/auth/oidc/start", "http://localhost:3005");
    start.searchParams.set("next", "http://localhost:3003/oauth/authorize?req=signed");
    if (selectAccount) start.searchParams.set("addAccount", "1");
    const response = await GET(new Request(start));
    const target = new URL(response.headers.get("location")!);
    const cookie = response.headers.get("set-cookie")!;
    expect(target.searchParams.get("prompt")).toBe(selectAccount ? "select_account" : null);
    expect(target.origin + target.pathname).toBe(`${ISSUER}/authorization`);
    expect(target.searchParams.get("redirect_uri")).toBe("http://localhost:3005/api/auth/oidc/callback");
    expect(target.searchParams.get("code_challenge_method")).toBe("S256");
    expect(target.searchParams.get("state")).toBeTruthy();
    expect(cookie).toContain("brian_oidc_tx=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=lax");
    expect(cookie).not.toContain("Domain=");
    expect(response.headers.getSetCookie()).toHaveLength(1);
  });

  it.each([
    "https://outside.example/oauth/authorize?req=signed",
    `http://localhost:3003/oauth/authorize?req=${"r".repeat(8192)}`,
  ])("refuses an invalid switch continuation before provider discovery", async next => {
    configure();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const start = new URL("/api/auth/oidc/start", "http://localhost:3005");
    start.searchParams.set("next", next);
    start.searchParams.set("addAccount", "1");
    const response = await GET(new Request(start));
    const retry = new URL(response.headers.get("location")!);
    expect(retry.origin + retry.pathname).toBe("http://localhost:3005/login");
    expect(retry.searchParams.get("error")).toBe("oidc_failed");
    expect(retry.searchParams.get("addAccount")).toBe("1");
    expect(retry.searchParams.has("next")).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(response.headers.getSetCookie().every(cookie => cookie.includes("Max-Age=0"))).toBe(true);
  });

  it("keeps the default app return for ordinary login with a rejected next", async () => {
    configure();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorization`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
    })));
    const start = new URL("/api/auth/oidc/start", "http://localhost:3005");
    start.searchParams.set("next", "https://outside.example/w/one");
    const response = await GET(new Request(start));
    expect(new URL(response.headers.get("location")!).pathname).toBe(new URL(`${ISSUER}/authorization`).pathname);
    const transaction = response.cookies.get("brian_oidc_tx")?.value;
    expect(transaction).toBeTruthy();
    expect(JSON.parse(Buffer.from(transaction!.split(".")[0], "base64url").toString())).not.toHaveProperty("next");
  });

  it("is unavailable when OIDC is disabled", async () => {
    const response = await GET(new Request("http://localhost:3005/api/auth/oidc/start"));
    expect(response.status).toBe(404);
  });
});

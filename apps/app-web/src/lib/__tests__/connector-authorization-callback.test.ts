import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildConnectorState } from "../connector-oauth-state";
import { en } from "@/lib/i18n/dictionaries/en";
import { GET } from "@/app/api/auth/callback/google-connector/route";

const nonce = "abcdefghijklmnopqrstuv";
const sessionId = "11111111-1111-4111-8111-111111111111";
const approvalId = "22222222-2222-4222-8222-222222222222";
const cookie = vi.hoisted(() => ({ nonce: "abcdefghijklmnopqrstuv" }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (key: string) => ({ value: key === "access_token" ? "fictional-token" : cookie.nonce }) }) }));
vi.mock("@/lib/i18n/server", () => ({ getServerDictionary: async () => ({ dict: en, locale: "en" }) }));
const callbackPath = "/api/auth/callback/google-connector";
const loopback = "https://localhost:3004";
const publicOrigin = "https://studio.example";
function request(popup = true, error?: string, origin = "https://app.example", connector = "gcal") {
  const state = buildConnectorState({ connector, workspaceId: "workspace", nonce, continuation: { sessionId, approvalId }, popup });
  return new Request(`${origin}${callbackPath}?${new URLSearchParams({ state, ...(error ? { error } : { code: "fictional-code" }) })}`);
}
beforeEach(() => {
  cookie.nonce = nonce;
  vi.stubEnv("USEBRIAN_EDITION", "hosted");
  vi.stubEnv("AUTHED_APP_URL", undefined);
  vi.stubEnv("NEXT_PUBLIC_AUTHED_APP_URL", undefined);
  vi.stubEnv("APP_URL", undefined);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function successfulFetch(complete = true) {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ refresh_token: "fictional-refresh" }))
    .mockResolvedValueOnce(Response.json({ connectorInstanceId: "33333333-3333-4333-8333-333333333333" }))
    .mockResolvedValueOnce(Response.json({}, { status: complete ? 200 : 403 }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
describe("[COMP:app-web/connector-authorization] Google popup callback", () => {
  it("signals success only after storing credentials and verified checkpoint completion", async () => {
    const fetch = successfulFetch();
    const response = await GET(request()); const html = await response.text();
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-security-policy")).toContain("script-src 'nonce-");
    expect(html).toContain('"ok":true');
    expect(html).toContain(sessionId);
    expect(html).not.toContain("fictional-refresh");
    expect(html).not.toContain("fictional-code");
    expect(fetch.mock.calls[2][0]).toContain(`/connector-authorization/${approvalId}/complete`);
  });
  it("reports a completion rejection without redirecting to Studio or claiming success", async () => {
    successfulFetch(false); const response = await GET(request());
    expect(response.headers.get("location")).toBeNull();
    expect(await response.text()).toContain('"ok":false');
  });
  it("reports consent denial without exchanging or storing credentials", async () => {
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const response = await GET(request(true, "access_denied"));
    expect(await response.text()).toContain('"ok":false');
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(["exchange", "store"])("reports %s failure inline", async (stage) => {
    const fetch = vi.fn();
    if (stage === "store") fetch.mockResolvedValueOnce(Response.json({ refresh_token: "fictional-refresh" }));
    fetch.mockResolvedValueOnce(new Response("failed", { status: 500 }));
    vi.stubGlobal("fetch", fetch);
    expect(await (await GET(request())).text()).toContain('"ok":false');
    expect(fetch).toHaveBeenCalledTimes(stage === "store" ? 2 : 1);
  });
  it("rejects an invalid state before any exchange or popup success signal", async () => {
    cookie.nonce = "wrong_nonce_abcdefghijkl";
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const response = await GET(request());
    expect(response.headers.get("location")).toBeNull();
    expect(await response.text()).toContain('"ok":false');
    expect(fetch).not.toHaveBeenCalled();
  });
  it("preserves the non-popup chat redirect", async () => {
    successfulFetch(); const response = await GET(request(false));
    expect(response.headers.get("location")).toBe(`https://app.example/w/workspace/chat?s=${sessionId}`);
  });
});

describe("[COMP:app-web/connector-oauth-callbacks] Google callback behind ingress", () => {
  it.each(["oss", "outpost", "hosted"])("exchanges and returns on AUTHED_APP_URL in %s", async (edition) => {
    vi.stubEnv("USEBRIAN_EDITION", edition);
    vi.stubEnv("AUTHED_APP_URL", publicOrigin);
    vi.stubEnv("NEXT_PUBLIC_AUTHED_APP_URL", "https://old.example");
    vi.stubEnv("APP_URL", loopback);
    const fetch = successfulFetch();

    const response = await GET(request(false, undefined, loopback));

    expect(fetch.mock.calls[0][0]).toBe("https://oauth2.googleapis.com/token");
    expect(fetch.mock.calls[0][1].body.get("redirect_uri")).toBe(publicOrigin + callbackPath);
    expect(response.headers.get("location")).toBe(`${publicOrigin}/w/workspace/chat?s=${sessionId}`);
  });

  it.each([
    ["oss", undefined, publicOrigin, publicOrigin],
    ["outpost", publicOrigin, undefined, publicOrigin],
    ["hosted", undefined, "https://marketing.example", loopback],
  ])("uses the expected fallback for %s and keeps exchange failures on that origin", async (edition, legacyPublic, appUrl, expected) => {
    vi.stubEnv("USEBRIAN_EDITION", edition);
    vi.stubEnv("NEXT_PUBLIC_AUTHED_APP_URL", legacyPublic);
    vi.stubEnv("APP_URL", appUrl);
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 400 }));
    vi.stubGlobal("fetch", fetch);

    const response = await GET(request(false, undefined, loopback));

    expect(fetch.mock.calls[0][1].body.get("redirect_uri")).toBe(expected + callbackPath);
    expect(response.headers.get("location")).toBe(`${expected}/w/workspace/studio/connectors?error=token_exchange_failed`);
  });

  it("passes the public URI to the API for a workspace-owned Drive client", async () => {
    vi.stubEnv("AUTHED_APP_URL", publicOrigin);
    const fetch = vi.fn().mockResolvedValueOnce(new Response("failed", { status: 400 }));
    vi.stubGlobal("fetch", fetch);

    const response = await GET(request(false, undefined, loopback, "gdrive-byo"));

    expect(fetch.mock.calls[0][0]).toContain("/api/connectors/gdrive/oauth-callback");
    expect(JSON.parse(fetch.mock.calls[0][1].body).redirectUri).toBe(publicOrigin + callbackPath);
    expect(response.headers.get("location")).toBe(`${publicOrigin}/w/workspace/studio/connectors?error=token_exchange_failed`);
  });
});

import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECTOR_OAUTH_STATE_COOKIE } from "../connector-oauth-state";
import { parseShopifySetupState, readSetupCookie, SHOPIFY_SETUP_COOKIE } from "../shopify-setup-state";

const mocks = vi.hoisted(() => ({ cookie: vi.fn(), fetch: vi.fn(), deleted: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: mocks.cookie }) }));
vi.mock("next/server", () => ({
  NextResponse: { redirect: (url: URL) => ({ url: url.href, cookies: { delete: mocks.deleted } }) },
}));
vi.mock("@/lib/internal-api-url", () => ({ INTERNAL_API_URL: "https://api.test" }));

const setupId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const instanceId = "33333333-3333-4333-8333-333333333333";
const nonce = "a".repeat(43);
const setupState = `${setupId}.${nonce}`;
const byoState = `shopify:re:${instanceId}:${workspaceId}:${nonce}`;
const appOrigin = "https://app.test";
const studioUrl = `${appOrigin}/w/${workspaceId}/studio/connectors`;
const providerParams = {
  code: "one-use+code",
  shop: "shop.myshopify.com",
  hmac: "signature",
  timestamp: "1234567890",
};
const clientId = "test-client-id";
const clientSecret = "test-signing-key";
let GET: typeof import("@/app/api/auth/callback/shopify/route").GET;

function callback(params: Record<string, string>) {
  return GET(new Request(`http://127.0.0.1:3003/api/auth/callback/shopify?${new URLSearchParams(params)}`));
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv("AUTHED_APP_URL", `${appOrigin}/ignored-base-path`);
  vi.stubEnv("SHOPIFY_CLIENT_ID", clientId);
  vi.stubEnv("SHOPIFY_CLIENT_SECRET", clientSecret);
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.fetch.mockResolvedValue({ ok: true });
  mocks.cookie.mockImplementation((name: string) => {
    if (name === SHOPIFY_SETUP_COOKIE) return { value: `${workspaceId}.${setupState}` };
    if (name === CONNECTOR_OAUTH_STATE_COOKIE) return { value: nonce };
    if (name === "access_token") return { value: "auth-cookie" };
    return undefined;
  });
  ({ GET } = await import("@/app/api/auth/callback/shopify/route"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("[COMP:app-web/shopify-setup] bound callback", () => {
  it("parses only exact setup state and keeps workspace correlation separate", () => {
    expect(parseShopifySetupState(setupState)?.id).toBe(setupId);
    expect(parseShopifySetupState(`${setupState}.extra`)).toBeNull();
    expect(readSetupCookie(`${workspaceId}.${setupState}`)?.workspaceId).toBe(workspaceId);
  });

  it("forwards the original provider parameters and returns to public setup review, not connected", async () => {
    const params = { ...providerParams, state: setupState };
    const response = await callback(params);
    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith("https://api.test/api/connectors/shopify/oauth-callback", {
      cache: "no-store",
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer auth-cookie" },
      body: JSON.stringify({ setupId, workspaceId, params }),
    });
    expect(response.url).toBe(`${studioUrl}?shopifySetup=${setupId}`);
    expect(mocks.deleted).toHaveBeenCalledWith(SHOPIFY_SETUP_COOKIE);
  });

  it("rejects a mismatched setup nonce to public teams before exchange", async () => {
    mocks.cookie.mockReturnValue({ value: `${workspaceId}.${setupId}.${"b".repeat(43)}` });
    const response = await callback({ ...providerParams, state: setupState });
    expect(response.url).toBe(`${appOrigin}/teams`);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("returns to public review with the setup ID after an uncertain response without retrying", async () => {
    mocks.fetch.mockRejectedValue(new Error("network"));
    const response = await callback({ ...providerParams, state: setupState });
    expect(response.url).toBe(`${studioUrl}?shopifySetup=${setupId}&setupError=review_required`);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.deleted).toHaveBeenCalledWith(SHOPIFY_SETUP_COOKIE);
  });
});

describe("[COMP:app-web/shopify-setup] connector callback", () => {
  it("returns to public Studio after the BYO API handoff", async () => {
    const params = { ...providerParams, state: byoState };
    mocks.fetch.mockResolvedValue(Response.json({ connectorInstanceId: instanceId }));
    const response = await callback(params);
    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(
      `https://api.test/api/connectors/shopify/oauth-callback?workspaceId=${workspaceId}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer auth-cookie" },
        body: JSON.stringify({ params, instanceId }),
      },
    );
    expect(response.url).toBe(`${studioUrl}?connected=shopify&instance=${instanceId}`);
  });

  it("returns to public Studio when the provider denies consent", async () => {
    const response = await callback({ state: byoState, error: "access_denied" });
    expect(response.url).toBe(`${studioUrl}?error=consent_denied`);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("returns to public login when the access cookie is absent", async () => {
    mocks.cookie.mockImplementation((name: string) => (
      name === CONNECTOR_OAUTH_STATE_COOKIE ? { value: nonce } : undefined
    ));
    const response = await callback({ ...providerParams, state: byoState });
    expect(response.url).toBe(`${appOrigin}/login`);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("uses the unchanged legacy token exchange and returns to public Studio", async () => {
    const { code, shop, timestamp } = providerParams;
    const state = `shopify:${workspaceId}:${nonce}`;
    const hmac = createHmac("sha256", clientSecret)
      .update(`code=${code}&shop=${shop}&state=${state}&timestamp=${timestamp}`)
      .digest("hex");
    mocks.fetch
      .mockResolvedValueOnce(Response.json({ access_token: "test-shop-token" }))
      .mockResolvedValueOnce(Response.json({ data: { shop: { myshopifyDomain: shop } } }))
      .mockResolvedValueOnce(Response.json({ connectorInstanceId: instanceId }));
    const response = await callback({ code, shop, timestamp, state, hmac });
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    expect(mocks.fetch).toHaveBeenNthCalledWith(1, `https://${shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, expiring: 1 }),
    });
    expect(response.url).toBe(`${studioUrl}?connected=shopify&instance=${instanceId}`);
  });
});

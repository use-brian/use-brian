import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as fathomCallback } from "@/app/api/auth/callback/fathom/route";
import { GET as msgraphCallback } from "@/app/api/auth/callback/msgraph/route";
import { GET as notionCallback } from "@/app/api/auth/callback/notion/route";
import { buildConnectorState, CONNECTOR_OAUTH_STATE_COOKIE } from "@/lib/connector-oauth-state";

const { getCookie } = vi.hoisted(() => {
  // These callbacks read provider config at module load.
  for (const provider of ["NOTION", "FATHOM"]) {
    vi.stubEnv(`PUBLIC_${provider}_CLIENT_ID`, "fixture-client");
    vi.stubEnv(`${provider}_CLIENT_SECRET`, "fixture-secret");
  }
  return { getCookie: vi.fn<(name: string) => { value: string } | undefined>() };
});
vi.mock("next/headers", () => ({ cookies: async () => ({ get: getCookie }) }));
vi.mock("@/lib/internal-api-url", () => ({ INTERNAL_API_URL: "https://internal.example" }));

const publicOrigin = "https://studio.example";
const ingressOrigin = "https://127.0.0.1:3004";
const workspaceId = "11111111-1111-4111-8111-111111111111";
const connectorInstanceId = "22222222-2222-4222-8222-222222222222";
const nonce = "abcdefghijklmnopqrstuv";
const code = "fixture-code";
const connectorsLocation = `${publicOrigin}/w/${workspaceId}/studio/connectors`;
const fetchMock = vi.fn<typeof fetch>();

function callbackRequest(connector: string, state = buildConnectorState({ connector, workspaceId, nonce })) {
  return new Request(`${ingressOrigin}/api/auth/callback/${connector}?${new URLSearchParams({ state, code })}`);
}

beforeEach(() => {
  vi.stubEnv("AUTHED_APP_URL", publicOrigin);
  vi.stubEnv("NEXT_PUBLIC_AUTHED_APP_URL", "https://legacy.example");
  vi.stubGlobal("fetch", fetchMock.mockReset());
  getCookie.mockImplementation((name) => {
    if (name === CONNECTOR_OAUTH_STATE_COOKIE) return { value: nonce };
    if (name === "access_token") return { value: "fixture-session" };
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("[COMP:app-web/connector-oauth-callbacks] Notion, Fathom, and Microsoft Graph behind ingress", () => {
  describe.each([
    { connector: "notion", callback: notionCallback, exchangeUrl: "https://api.notion.com/v1/oauth/token" },
    { connector: "fathom", callback: fathomCallback, exchangeUrl: "https://api.fathom.ai/external/v1/oauth2/token" },
    {
      connector: "msgraph",
      callback: msgraphCallback,
      exchangeUrl: `https://internal.example/api/connectors/msgraph/oauth-callback?workspaceId=${workspaceId}`,
    },
  ])("$connector", ({ connector, callback, exchangeUrl }) => {
    it("sends the exact public callback URI and returns the browser to the public connectors page", async () => {
      if (connector !== "msgraph") {
        fetchMock.mockResolvedValueOnce(Response.json({ access_token: "fixture-access", refresh_token: "fixture-refresh" }));
      }
      if (connector === "fathom") {
        fetchMock.mockResolvedValueOnce(Response.json({ email: "user@example.test" }));
      }
      fetchMock.mockResolvedValueOnce(Response.json({ connectorInstanceId }));

      const response = await callback(callbackRequest(connector));

      const [target, init] = fetchMock.mock.calls[0];
      expect(target).toBe(exchangeUrl);
      const body = init?.body;
      const exchangeUri = connector === "fathom"
        ? (body as URLSearchParams).get("redirect_uri")
        : JSON.parse(body as string)[connector === "msgraph" ? "redirectUri" : "redirect_uri"];
      expect(exchangeUri).toBe(`${publicOrigin}/api/auth/callback/${connector}`);
      expect(response.headers.get("location")).toBe(`${connectorsLocation}?connected=${connector}&instance=${connectorInstanceId}`);
    });

    it("returns exchange failures to the public connectors page", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      fetchMock.mockResolvedValueOnce(new Response("exchange rejected", { status: 400 }));

      const response = await callback(callbackRequest(connector));

      expect(response.headers.get("location")).toBe(`${connectorsLocation}?error=token_exchange_failed`);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("returns invalid state to the public connectors page without exchanging the code", async () => {
      getCookie.mockReturnValue(undefined);

      const response = await callback(callbackRequest(connector));

      expect(response.headers.get("location")).toBe(`${connectorsLocation}?error=invalid_state`);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("still forwards Notion desktop callbacks to the validated shell loopback", async () => {
    const loopback = "http://127.0.0.1:43123/cb";
    const state = `d1.${Buffer.from(JSON.stringify({ c: "notion", w: workspaceId, n: nonce, l: loopback })).toString("base64url")}`;

    const response = await notionCallback(callbackRequest("notion", state));

    expect(response.headers.get("location")).toBe(`${loopback}?state=${nonce}&code=${code}`);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

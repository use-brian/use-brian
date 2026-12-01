import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

vi.mock("@/lib/cloudflare-access", () => ({
  authorizeCloudflareOwner: async () => ({ ok: true }),
}));
vi.mock("@/lib/internal-api-url", () => ({ INTERNAL_API_URL: "http://api.internal" }));

const listener = "https://localhost:3004";
const app = "https://brian.example";
const request = () => new Request(`${listener}/api/auth/local-session?next=%2Fw%2Fone`);

beforeEach(() => {
  vi.stubEnv("USEBRIAN_EDITION", "oss");
  vi.stubEnv("AUTHED_APP_URL", app);
  vi.stubEnv("APP_URL", listener);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("[COMP:app-web/local-session-route] public return behind ingress", () => {
  it("returns to the public deep link after opening the local-owner session", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      accessToken: "fixture-access", refreshToken: "fixture-refresh",
      user: { id: "fixture-user" },
    })));

    const response = await GET(request());

    expect(response.headers.get("location")).toBe(`${app}/w/one`);
    expect(response.headers.get("set-cookie")).toContain("access_token=");
  });

  it("keeps an API failure on the public app", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 503 })));

    const response = await GET(request());

    expect(response.headers.get("location")).toBe(`${app}/accounts?error=local_session_failed&next=%2Fw%2Fone`);
  });
});

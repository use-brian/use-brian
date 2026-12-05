/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/lib/i18n/dictionaries/en";
import ConnectorsPage from "../page";

const { authFetch, connectConnector, refresh, router } = vi.hoisted(() => ({
  authFetch: vi.fn(),
  connectConnector: vi.fn(),
  refresh: vi.fn(),
  router: { replace: vi.fn() },
}));
vi.mock("@/lib/auth-fetch", () => ({ authFetch }));
vi.mock("@/lib/runtime-public-config", () => ({
  publicRuntimeConfig: () => ({ apiUrl: "https://api.example.org", googleClientId: "managed-client" }),
}));
vi.mock("@/lib/i18n/client", () => ({ useT: () => en }));
vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaces: () => ({ activeId: "11111111-1111-4111-8111-111111111111", active: null }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/w/11111111-1111-4111-8111-111111111111/studio/connectors",
  useSearchParams: () => new URLSearchParams(window.location.hash.split("?")[1] ?? ""),
}));
vi.mock("../use-connectors-list", () => ({
  useConnectorsList: () => ({
    connectors: [{ id: "gdrive", name: "Google Drive", oauthRequired: true, connected: false }],
    loading: false,
    refresh,
  }),
}));
vi.mock("@/components/connectors/shopify-reviewed-setup", () => ({ ShopifySetupResume: () => null }));
vi.mock("@/components/studio/studio-topbar", () => ({ StudioTopbarActions: () => null }));

declare const jsdom: { reconfigure(options: { url: string }): void };
const labels = en.settings.connectors;
const workspaceRoute = "/w/11111111-1111-4111-8111-111111111111/studio/connectors";
const callback = "https://outpost.example.org/api/auth/callback/google-connector";
const fileUrl = "file:///app/renderer/index.html?app=https://outpost.example.org&api=https://api.example.org";
let host: HTMLDivElement;
let root: Root;

async function click(label: string) {
  const button = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(label));
  expect(button, label).toBeDefined();
  expect(button!.disabled).toBe(false);
  await act(async () => button!.click());
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  jsdom.reconfigure({ url: `${fileUrl}#${workspaceRoute}` });
  vi.stubGlobal("usebrianDesktop", { connectConnector });
  authFetch.mockImplementation(async (url: string) =>
    Response.json(url.endsWith("/app-credentials") ? { clientId: "company-client" } : {}),
  );
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  jsdom.reconfigure({ url: "http://localhost:3000/" });
});

describe("[COMP:app-web/studio-connectors] Google Drive from bundled Studio", () => {
  it.each(["managed", "company"])("starts %s consent using the deployment callback and selected grant", async (mode) => {
    await act(async () => root.render(<ConnectorsPage />));
    await click(labels.connectBtn);
    if (mode === "company") {
      await click(labels.gdriveConnect.byoTitle);
      expect(host.querySelector("code")?.textContent).toBe(callback);
      const fields = [
        [labels.gdriveConnect.clientIdPlaceholder, "company-client"],
        [labels.gdriveConnect.clientSecretPlaceholder, "fictional-secret"],
        [labels.gdriveConnect.projectNumberPlaceholder, "123456"],
        [labels.gdriveConnect.pickerApiKeyPlaceholder, "fictional-picker"],
      ];
      for (const [placeholder, value] of fields) {
        const input = [...host.querySelectorAll("input")].find((i) => i.placeholder === placeholder)!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
      await click(labels.gdriveConnect.connectBtn);
      expect([...host.querySelectorAll("button")].find((b) => b.textContent === labels.gdriveConnect.connectBtn)?.disabled).toBe(false);
    } else {
      await click(labels.gdriveConnect.managedTitle);
    }
    expect(connectConnector).toHaveBeenCalledTimes(1);
    const [request] = connectConnector.mock.calls[0]!;
    expect(request).toMatchObject({ connector: mode === "company" ? "gdrive-byo" : "gdrive", workspaceId: "11111111-1111-4111-8111-111111111111", redirectUri: callback });
    const google = new URL(request.authorizeUrl);
    expect(google.origin).toBe("https://accounts.google.com");
    expect(google.searchParams.get("redirect_uri")).toBe(callback);
    expect(google.searchParams.get("client_id")).toBe(mode === "company" ? "company-client" : "managed-client");
    expect(google.searchParams.get("scope")?.includes("/auth/drive.readonly")).toBe(mode === "company");
    expect(google.searchParams.has("state")).toBe(false);
    expect(request.authorizeUrl).not.toContain("fictional-secret");
  });

  it("shows how to recover when the shell has no eligible deployment URL", async () => {
    jsdom.reconfigure({ url: `file:///app/index.html?api=https://api.example.org#${workspaceRoute}` });
    await act(async () => root.render(<ConnectorsPage />));
    await click(labels.connectBtn);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(labels.gdriveConnect.errDesktopCallback);
    expect([...host.querySelectorAll("button")].find((b) => b.textContent?.startsWith(labels.gdriveConnect.managedTitle))?.disabled).toBe(true);
    await click(labels.gdriveConnect.byoTitle);
    expect(host.textContent).not.toContain("file://");
    expect(connectConnector).not.toHaveBeenCalled();
  });

  it("consumes the connected instance from the hash route, preserving remaining route parameters", async () => {
    jsdom.reconfigure({ url: `${fileUrl}#${workspaceRoute}?connected=gdrive&instance=abc&keep=1` });
    await act(async () => root.render(<ConnectorsPage />));
    expect(refresh).toHaveBeenCalled();
    expect(router.replace).toHaveBeenCalledWith(`${workspaceRoute}?keep=1`, { scroll: false });
  });
});

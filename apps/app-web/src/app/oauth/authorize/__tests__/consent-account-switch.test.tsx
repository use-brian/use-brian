// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveRuntimePublicConfig } from "@/lib/runtime-public-config";
import { en } from "@/lib/i18n/dictionaries/en";
import { ConsentAccountChooser, ConsentAccountSwitch } from "../consent-account-switch";

const params = new URLSearchParams();
vi.mock("next/navigation", () => ({ useSearchParams: () => params }));
vi.mock("@/lib/i18n/client", () => ({ useT: () => en }));

const resource = "11111111-1111-4111-8111-111111111111";
const signed = "signed+request/with=state";
let host: HTMLElement, root: Root;
const link = (label: string) => new URL([...host.querySelectorAll("a")].find(a => a.textContent === label)!.href);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn());
  for (const key of [...params.keys()]) params.delete(key);
  params.set("req", signed);
  params.set("next", "https://other.example.test/");
  window.__USE_BRIAN_PUBLIC_CONFIG__ = resolveRuntimePublicConfig({
    USEBRIAN_EDITION: "outpost", PUBLIC_PRIMARY_AUTH_URL: "https://auth.example.test",
  });
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.cookie = "accounts_dir=; Max-Age=0; Path=/";
  delete window.__USE_BRIAN_PUBLIC_CONFIG__;
  vi.unstubAllGlobals();
});

describe("[COMP:app-web/consent-account-switch] OAuth account selection", () => {
  it.each([
    {}, { assistant: resource }, { application: resource }, { application: resource, service: "1" }, { email: "1" },
  ] as Record<string, string>[])("retains the signed request and resource through a new sign-in (%j)", async target => {
    Object.entries(target).forEach(([key, value]) => params.set(key, value));
    await act(async () => root.render(<ConsentAccountSwitch />));
    const login = link(en.desktopSession.switchAccount);
    expect(login.origin + login.pathname).toBe("https://auth.example.test/login");
    expect(login.searchParams.get("addAccount")).toBe("1");
    const next = new URL(login.searchParams.get("next")!);
    expect(next.origin + next.pathname).toBe(window.location.origin + "/oauth/authorize");
    expect(Object.fromEntries(next.searchParams)).toEqual({ req: signed, ...target });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("offers saved accounts on the hosted primary and recovers a failed switch before approval", async () => {
    window.__USE_BRIAN_PUBLIC_CONFIG__!.edition = "hosted";
    const saved = { id: resource, name: "Robin Vale", email: "robin@example.test" };
    document.cookie = "accounts_dir=" + encodeURIComponent(JSON.stringify([saved])) + "; Path=/";
    await act(async () => root.render(<ConsentAccountSwitch />));
    const choose = link(en.desktopSession.switchAccount);
    expect(choose.origin).toBe(window.location.origin);
    expect(choose.searchParams.get("chooseAccount")).toBe("1");

    params.set("accountError", "reauth");
    await act(async () => root.render(<ConsentAccountChooser />));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(en.workspaceSwitcher.accountSessionExpired);
    const chooseSaved = link(saved.email);
    expect(chooseSaved.origin + chooseSaved.pathname).toBe("https://auth.example.test/api/auth/switch-account-and-return");
    expect(chooseSaved.searchParams.get("accountId")).toBe(saved.id);
    const review = link(en.desktopSession.cancel);
    expect(Object.fromEntries(review.searchParams)).toEqual({ req: signed });
    expect(chooseSaved.searchParams.get("next")).toBe(review.href);
    expect(link(en.workspaceSwitcher.addAnotherAccount).searchParams.get("next")).toBe(review.href);
    expect(host.textContent).not.toContain(en.applicationConsent.allow);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("omits account switching on a single-owner installation", async () => {
    window.__USE_BRIAN_PUBLIC_CONFIG__ = resolveRuntimePublicConfig({ USEBRIAN_EDITION: "oss" });
    await act(async () => root.render(<ConsentAccountSwitch />));
    expect(host.querySelector("a")).toBeNull();
  });
});

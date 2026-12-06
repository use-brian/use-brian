import { z } from "zod";
import { buildDelegatedLoginUrl, primaryAuthUrl } from "@/lib/primary-auth";
import { publicRuntimeConfig } from "@/lib/runtime-public-config";

type ConsentParams = Pick<URLSearchParams, "get">;

/** Rebuild the pending review using only the signed request and its resource. */
export function consentReturnUrl(params: ConsentParams, origin: string): URL {
  const next = new URL("/oauth/authorize", origin);
  next.searchParams.set("req", z.string().min(1).max(16384).parse(params.get("req")));
  const application = params.get("application");
  const assistant = params.get("assistant");
  if (params.get("email") === "1") {
    next.searchParams.set("email", "1");
  } else if (application) {
    next.searchParams.set("application", z.string().uuid().parse(application));
    if (params.get("service") === "1") next.searchParams.set("service", "1");
  } else if (assistant) {
    next.searchParams.set("assistant", z.string().uuid().parse(assistant));
  }
  return next;
}

export function consentLoginUrl(next: URL, addAccount = false): URL {
  const raw = publicRuntimeConfig().primaryAuthUrl || primaryAuthUrl();
  if (!raw) throw Error("access_unavailable");
  const portal = new URL(raw);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(portal.hostname);
  if (portal.username || portal.password || portal.pathname !== "/" || portal.search || portal.hash ||
      (portal.protocol !== "https:" && !(portal.protocol === "http:" && loopback))) throw Error("access_unavailable");
  return new URL(buildDelegatedLoginUrl(portal.origin, next.href, { addAccount }));
}

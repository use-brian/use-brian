import { NextResponse } from "next/server";
import { portalConfig } from "./lib/config";
import { portalContentSecurityPolicy } from "./lib/security-headers";

export const config = { matcher: "/logout" };

export function proxy() {
  const response = NextResponse.next();
  // Native forms need Origin on POST, and Chrome checks form-action again on redirect.
  response.headers.set("Referrer-Policy", "same-origin");
  response.headers.set("Content-Security-Policy", portalContentSecurityPolicy(portalConfig().appOrigin));
  return response;
}

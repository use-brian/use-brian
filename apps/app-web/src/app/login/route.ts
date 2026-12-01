import { NextResponse } from "next/server";
import {
  buildDelegatedLoginUrl,
  primaryAuthUrl,
  publicAppUrl,
  webAppUrl,
} from "@/lib/primary-auth";
import { usebrianEdition } from "@/lib/edition";
import { ossSignedOutRedirect } from "@/lib/oss-entry";
import { resolveAppLoginReturn } from "./login-return";

/**
 * Redirect-only compatibility entry for app-origin `/login`.
 *
 * Interactive account authentication belongs to the primary web app, whose
 * canonical login offers every supported provider. This route deliberately
 * renders no HTML: the deleted predecessor was a client-side Google-only page
 * that flashed before forwarding hosted users to the real login.
 *
 * Hosted production → the configured auth primary.
 * Hosted development → apps/web on localhost:3000.
 * OSS → the local-owner session (there is no hosted account login).
 *
 * Spec: docs/architecture/platform/auth.md → "Design rule: usebrian.ai →
 * sub-app, not the other way round".
 * [COMP:app-web/login-delegation]
 */

const ERROR_RE = /^[a-z0-9_]{1,64}$/;

export function GET(request: Request): NextResponse {
  const requestUrl = publicAppUrl(request.url);
  const returnUrl = resolveAppLoginReturn(
    requestUrl,
    requestUrl.searchParams.get("next"),
  );
  const returnPath = `${returnUrl.pathname}${returnUrl.search}${returnUrl.hash}`;

  const ossEntry = ossSignedOutRedirect(returnPath);
  if (ossEntry) {
    return NextResponse.redirect(
      new URL(ossEntry, requestUrl),
    );
  }

  const rawError = requestUrl.searchParams.get("error");
  const error = rawError && ERROR_RE.test(rawError) ? rawError : null;
  const primary = primaryAuthUrl();
  if (usebrianEdition() === "outpost" && primary === null) {
    return NextResponse.json({ error: "auth_primary_unconfigured" }, { status: 503 });
  }
  return NextResponse.redirect(
    buildDelegatedLoginUrl(primary ?? webAppUrl(), returnUrl.toString(), {
      addAccount: requestUrl.searchParams.get("addAccount") === "1",
      error,
    }),
  );
}

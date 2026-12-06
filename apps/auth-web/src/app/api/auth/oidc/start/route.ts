import { NextResponse } from "next/server";
import { portalConfig } from "@/lib/config";
import { loginUrl } from "@/lib/origins";
import { authorizationUrl, discoverOidc, pkceChallenge } from "@/lib/oidc";
import {
  clearOidcTransaction,
  oidcReturnUrl,
  oidcTransactionCookies,
  OIDC_TRANSACTION_MAX_AGE,
  randomBase64Url,
} from "@/lib/oidc-transaction";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const config = portalConfig();
  if (!config.oidcEnabled || !config.oidc) {
    return clearOidcTransaction(NextResponse.json({ error: "oidc_signin_unavailable" }, { status: 404 }));
  }
  const requestUrl = new URL(request.url);
  const rawNext = requestUrl.searchParams.get("next");
  const selectAccount = requestUrl.searchParams.get("addAccount") === "1";
  const { next, tooLong } = oidcReturnUrl(rawNext, config);
  const fail = (retryNext: URL | null) => clearOidcTransaction(
    NextResponse.redirect(loginUrl(config, retryNext, "oidc_failed", selectAccount)),
  );
  if (tooLong || (selectAccount && rawNext !== null && !next)) return fail(null);

  const transaction = {
    state: randomBase64Url(),
    nonce: randomBase64Url(),
    verifier: randomBase64Url(48),
    createdAt: Date.now(),
    ...(next ? { next: next.href } : {}),
    ...(selectAccount ? { selectAccount: true } : {}),
  };
  const cookies = oidcTransactionCookies(transaction, config.oidc.bridgeSecret);
  if (!cookies) return fail(null);
  try {
    const metadata = await discoverOidc(config);
    const response = NextResponse.redirect(authorizationUrl(metadata, config, {
      state: transaction.state,
      nonce: transaction.nonce,
      challenge: pkceChallenge(transaction.verifier),
      selectAccount: transaction.selectAccount,
    }));
    for (const cookie of cookies) {
      response.cookies.set({ ...cookie,
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: OIDC_TRANSACTION_MAX_AGE,
      });
    }
    return response;
  } catch {
    return fail(next);
  }
}

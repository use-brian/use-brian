import { withConnectWorkspace } from "@/lib/connector-auto-expose";
import {SHOPIFY_SETUP_COOKIE,parseShopifySetupState,readSetupCookie} from "@/lib/shopify-setup-state";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  CONNECTOR_OAUTH_STATE_COOKIE,
  parseConnectorState,
  verifyConnectorState,
} from "@/lib/connector-oauth-state";
import {
  buildShopifyTokenExchangeBody,
  classifyShopifyTokens,
  verifyShopifyCallbackHmac,
  type ShopifyTokenResponse,
} from "@/lib/shopify-oauth";
import { normalizeShopifyShopDomain } from "@/lib/shopify-domain";
import { publicAppUrl } from "@/lib/primary-auth";
// SERVER-side hop to the API — must be INTERNAL_API_URL, never the browser's
// runtime public API URL. It is empty in development so the
// browser goes through the /api rewrite; a Route Handler runs in Node, where a
// relative URL has no origin and fetch throws ERR_INVALID_URL. That is why the
// Shopify connect died at store-credentials on 2026-07-29 AFTER a fully
// successful consent + token exchange. In production the same var resolves to
// the PUBLIC origin, which sends app-web's own call back out through the CDN —
// the exact Cloudflare-Access-returns-HTML trap documented in
// lib/internal-api-url.ts.
import { INTERNAL_API_URL as API_URL } from "@/lib/internal-api-url";
const SHOPIFY_CLIENT_ID =
  process.env.SHOPIFY_CLIENT_ID ?? "";
const SHOPIFY_CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET ?? "";

// Keep in sync with SHOPIFY_API_VERSION in packages/api/src/shopify/client.ts
// (roll quarterly). Only used for the best-effort identity fetch below.
const SHOPIFY_API_VERSION = "2026-04";

/**
 * Shopify OAuth callback (Notion/Fathom template + Shopify deltas).
 *
 * Deltas: the token endpoint is per-shop (`https://{shop}/admin/oauth/
 * access_token`), and Shopify signs the callback query with an `hmac` param
 * (hex HMAC-SHA256 of the sorted query, keyed by the app client secret) that
 * is verified IN ADDITION to our own `state` nonce, before any exchange.
 * The exchanged token may be expiring (access + rotating refresh + expiry —
 * public apps after 2026-04) or legacy non-expiring; both are POSTed as the
 * `shopifyTokens` tuple and the shape discriminates downstream.
 *
 * TWO paths land here, split on whether `state` carries an `instanceId`:
 *
 *  - **BYO (live)** — the instance already holds the MERCHANT's own app
 *    credentials, stored before the redirect. This route does the CSRF gate and
 *    nothing else, then forwards the raw query to
 *    `POST /api/connectors/shopify/oauth-callback`. Verification and the code
 *    exchange happen in the API **because app-web has no database and must never
 *    receive a client secret** — that is the whole reason for the split.
 *  - **Use Brian-owned app (dormant)** — exchanged inline against
 *    `SHOPIFY_CLIENT_ID`/`SHOPIFY_CLIENT_SECRET`. No such app is configured, so
 *    this half fails closed; kept because the flow is correct and expensive to
 *    re-derive (the `expiring: 1` exchange, the double gate, rotate-persist).
 *
 * See docs/architecture/integrations/shopify.md → "Per-merchant app credentials".
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const returnOrigin = publicAppUrl(url).origin;
  const code = url.searchParams.get("code");
  const stateRaw = url.searchParams.get("state") ?? ""; // "shopify[:add]:<workspaceId>:<nonce>"
  const pending=parseShopifySetupState(stateRaw);
  if(pending){
    const store=await cookies(),binding=readSetupCookie(store.get(SHOPIFY_SETUP_COOKIE)?.value??'');
    if(!binding||binding.id!==pending.id||!verifyConnectorState({stateNonce:pending.nonce,cookieNonce:binding.nonce}))return NextResponse.redirect(new URL('/teams',returnOrigin));
    const destination=new URL(`/w/${binding.workspaceId}/studio/connectors`,returnOrigin);
    destination.searchParams.set('shopifySetup',pending.id);
    const token=store.get('access_token')?.value;
    // Never replay the exchange automatically after an uncertain response.
    if(token&&code&&!url.searchParams.get('error')){
      try{
        const params=Object.fromEntries(url.searchParams.entries());
        const response=await fetch(`${API_URL}/api/connectors/shopify/oauth-callback`,{cache:'no-store',method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},body:JSON.stringify({setupId:pending.id,workspaceId:binding.workspaceId,params})});
        if(!response.ok)destination.searchParams.set('setupError','review_required');
      }catch{destination.searchParams.set('setupError','review_required');}
    }else destination.searchParams.set('setupError','review_required');
    const response=NextResponse.redirect(destination);response.cookies.delete(SHOPIFY_SETUP_COOKIE);return response;
  }
  const error = url.searchParams.get("error");
  const shopDomain = normalizeShopifyShopDomain(url.searchParams.get("shop") ?? "");

  const { connector: intent, createNew, instanceId, workspaceId, nonce } = parseConnectorState(stateRaw);
  const validIntent = intent === "shopify";

  if (error || !code || !validIntent || !shopDomain) {
    return NextResponse.redirect(
      new URL(connectorsPath(workspaceId, { error: "consent_denied" }), returnOrigin),
    );
  }

  // CSRF gate: the `state` nonce must match the companion cookie set before
  // the provider redirect; reject a forged callback before token exchange so
  // an attacker's token can't be bound to the victim. This is the ONE job that
  // has to happen here rather than in the API, because the cookie lives here.
  const cookieStore = await cookies();
  const cookieNonce = cookieStore.get(CONNECTOR_OAUTH_STATE_COOKIE)?.value;
  if (!verifyConnectorState({ stateNonce: nonce, cookieNonce })) {
    return NextResponse.redirect(
      new URL(connectorsPath(workspaceId, { error: "invalid_state" }), returnOrigin),
    );
  }

  const accessTokenCookie = cookieStore.get("access_token")?.value;
  if (!accessTokenCookie) {
    return NextResponse.redirect(new URL("/login", returnOrigin));
  }

  // BYO path (the live one): the instance already holds the MERCHANT's app
  // credentials, so verification and the code exchange happen in the API where
  // that secret lives. Forward the raw query and let the API do the rest —
  // app-web must never receive a client secret.
  if (instanceId) {
    const params: Record<string, string> = {};
    for (const [key, value] of url.searchParams.entries()) params[key] = value;
    try {
      const res = await fetch(withConnectWorkspace(`${API_URL}/api/connectors/shopify/oauth-callback`, workspaceId), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessTokenCookie}`,
        },
        body: JSON.stringify({ params, instanceId }),
      });
      if (!res.ok) {
        const detail = (await res.json().catch(() => ({}))) as { error?: string };
        console.error("[shopify] oauth-callback rejected:", res.status, detail.error);
        return NextResponse.redirect(
          new URL(
            connectorsPath(workspaceId, {
              error: detail.error === "invalid_hmac" ? "invalid_state" : "store_failed",
            }),
            returnOrigin,
          ),
        );
      }
      const stored = (await res.json().catch(() => ({}))) as { connectorInstanceId?: string };
      return NextResponse.redirect(
        new URL(
          connectorsPath(workspaceId, { connected: "shopify", instance: stored.connectorInstanceId ?? instanceId }),
          returnOrigin,
        ),
      );
    } catch (err) {
      console.error("[shopify] oauth-callback hop failed:", err);
      return NextResponse.redirect(
        new URL(connectorsPath(workspaceId, { error: "unexpected" }), returnOrigin),
      );
    }
  }

  // Legacy path: a Use Brian-owned app, exchanged here against the deployment
  // credentials. Unreachable while no such app is configured; see shopify.md.
  if (!SHOPIFY_CLIENT_ID || !SHOPIFY_CLIENT_SECRET) {
    console.error("[shopify] callback hit with no instanceId and no app credentials configured");
    return NextResponse.redirect(
      new URL(connectorsPath(workspaceId, { error: "unexpected" }), returnOrigin),
    );
  }

  // Shopify's own signature over the callback query — the second gate.
  if (!verifyShopifyCallbackHmac(url.searchParams, SHOPIFY_CLIENT_SECRET)) {
    return NextResponse.redirect(
      new URL(connectorsPath(workspaceId, { error: "invalid_state" }), returnOrigin),
    );
  }

  try {
    const tokenRes = await fetch(`https://${shopDomain}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(
        buildShopifyTokenExchangeBody({
          clientId: SHOPIFY_CLIENT_ID,
          clientSecret: SHOPIFY_CLIENT_SECRET,
          code,
        }),
      ),
    });

    if (!tokenRes.ok) {
      console.error("[shopify] token exchange failed:", await tokenRes.text());
      return NextResponse.redirect(
        new URL(connectorsPath(workspaceId, { error: "token_exchange_failed" }), returnOrigin),
      );
    }

    const tokens = (await tokenRes.json()) as ShopifyTokenResponse;

    // Expiring offline token (what `expiring: 1` asks for) vs a legacy
    // non-expiring one: only the former carries refresh_token + expires_in,
    // and the resulting tuple SHAPE is what discriminates downstream.
    const classified = classifyShopifyTokens(tokens, Date.now());

    if (!classified) {
      console.error("[shopify] incomplete token response");
      return NextResponse.redirect(
        new URL(connectorsPath(workspaceId, { error: "no_access_token" }), returnOrigin),
      );
    }

    const managed = !!classified.refreshToken;
    const expiresAt = classified.expiresAt;

    // Best-effort identity fetch — confirms the token works and picks up the
    // canonical myshopify domain. Failure is non-fatal (the `shop` param is
    // already validated + canonical).
    let canonicalDomain = shopDomain;
    try {
      const shopRes = await fetch(
        `https://${shopDomain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Access-Token": classified.accessToken,
          },
          body: JSON.stringify({ query: "query { shop { name myshopifyDomain } }" }),
        },
      );
      if (shopRes.ok) {
        const payload = (await shopRes.json()) as {
          data?: { shop?: { myshopifyDomain?: string } };
        };
        const reported = normalizeShopifyShopDomain(payload.data?.shop?.myshopifyDomain ?? "");
        if (reported) canonicalDomain = reported;
      }
    } catch (err) {
      console.error("[shopify] shop identity fetch failed:", err);
    }

    const accessToken = accessTokenCookie;

    const storeRes = await fetch(withConnectWorkspace(`${API_URL}/api/connectors/shopify/store-credentials`, workspaceId), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        shopifyTokens: {
          accessToken: classified.accessToken,
          ...(managed ? { refreshToken: classified.refreshToken, expiresAt } : {}),
          shopDomain: canonicalDomain,
        },
        // The shop domain plays the connectedEmail role in the Settings UI
        // ("Connected: mystore.myshopify.com").
        email: canonicalDomain,
        // Reconnect re-points the existing row; otherwise connect /
        // add-another. Mutually exclusive. Instance label = shop domain (D3).
        ...(instanceId
          ? { instanceId }
          : { createNew, label: createNew ? canonicalDomain : undefined }),
      }),
    });

    if (!storeRes.ok) {
      console.error("[shopify] store credentials failed:", await storeRes.text());
      return NextResponse.redirect(
        new URL(connectorsPath(workspaceId, { error: "store_failed" }), returnOrigin),
      );
    }

    const stored = (await storeRes.json().catch(() => ({}))) as {
      connectorInstanceId?: string;
    };

    return NextResponse.redirect(
      new URL(
        connectorsPath(workspaceId, {
          connected: "shopify",
          instance: stored.connectorInstanceId,
        }),
        returnOrigin,
      ),
    );
  } catch (err) {
    console.error("[shopify] callback error:", err);
    return NextResponse.redirect(
      new URL(connectorsPath(workspaceId, { error: "unexpected" }), returnOrigin),
    );
  }
}

function connectorsPath(
  workspaceId: string | undefined,
  query: { connected?: string; instance?: string; error?: string },
): string {
  if (!workspaceId) return "/teams";
  const sp = new URLSearchParams();
  if (query.connected) sp.set("connected", query.connected);
  if (query.instance) sp.set("instance", query.instance);
  if (query.error) sp.set("error", query.error);
  const qs = sp.toString();
  return `/w/${workspaceId}/studio/connectors${qs ? `?${qs}` : ""}`;
}

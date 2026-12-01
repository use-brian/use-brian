import { withConnectWorkspace } from "@/lib/connector-auto-expose";
import { INTERNAL_API_URL } from "@/lib/internal-api-url";
import { publicAppUrl } from "@/lib/primary-auth";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  CONNECTOR_OAUTH_STATE_COOKIE,
  parseConnectorState,
  verifyConnectorState,
} from "@/lib/connector-oauth-state";
import { completeConnectorAuthorizationAfterOAuth } from "@/lib/connector-authorization-completion";

const FATHOM_CLIENT_ID =
  process.env.PUBLIC_FATHOM_CLIENT_ID ??
  process.env.FATHOM_CLIENT_ID ??
  "";
const FATHOM_CLIENT_SECRET = process.env.FATHOM_CLIENT_SECRET ?? "";

const FATHOM_TOKEN_URL = "https://api.fathom.ai/external/v1/oauth2/token";
const FATHOM_API_BASE = "https://api.fathom.ai/external/v1";

/**
 * Fathom OAuth callback for the meeting-notes connector — app-web copy.
 *
 * Ported from `apps/web/src/app/api/auth/callback/fathom/route.ts`
 * (app consolidation §9 #5). Exchanges the authorization code server-side,
 * fetches the connected user's email for the Settings UI, then POSTs the
 * encrypted token tuple to `/api/connectors/fathom/store-credentials`.
 *
 * app-web delta: the connectors page threads the active workspace id into
 * `state` (`fathom:<workspaceId>` or `fathom:add:<workspaceId>`). This callback
 * parses the intent + workspace id and redirects to the workspace-scoped route.
 *
 * INFRA (degraded): requires runtime public `FATHOM_CLIENT_ID` /
 * `FATHOM_CLIENT_SECRET` and a `app.usebrian.ai/...` redirect_uri allowlisted
 * with Fathom. Doc-web does not set these yet, so the connect button can't
 * reach this callback until that lands.
 *
 * See docs/architecture/integrations/fathom.md.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const appOrigin = publicAppUrl(url).origin;
  const code = url.searchParams.get("code");
  const stateRaw = url.searchParams.get("state") ?? ""; // "fathom[:add]:<workspaceId>:<nonce>"
  const error = url.searchParams.get("error");

  const { connector: intent, createNew, instanceId, workspaceId, nonce, continuation } = parseConnectorState(stateRaw);
  const validIntent = intent === "fathom";

  if (error || !code || !validIntent) {
    return NextResponse.redirect(
      new URL(connectorsPath(workspaceId, { error: "consent_denied" }), appOrigin),
    );
  }

  // CSRF gate (WS3 #5): the `state` nonce must match the companion cookie set
  // before the provider redirect; reject a forged callback before token
  // exchange so an attacker's token can't be bound to the victim.
  const cookieStore = await cookies();
  const cookieNonce = cookieStore.get(CONNECTOR_OAUTH_STATE_COOKIE)?.value;
  if (!verifyConnectorState({ stateNonce: nonce, cookieNonce })) {
    return NextResponse.redirect(
      new URL(connectorsPath(workspaceId, { error: "invalid_state" }), appOrigin),
    );
  }

  try {
    const redirectUri = `${appOrigin}/api/auth/callback/fathom`;

    const tokenRes = await fetch(FATHOM_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: FATHOM_CLIENT_ID,
        client_secret: FATHOM_CLIENT_SECRET,
        redirect_uri: redirectUri,
      }),
    });

    if (!tokenRes.ok) {
      console.error("[fathom] token exchange failed:", await tokenRes.text());
      return NextResponse.redirect(
        new URL(connectorsPath(workspaceId, { error: "token_exchange_failed" }), appOrigin),
      );
    }

    const tokens = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      token_type?: string;
      scope?: string;
    };

    if (!tokens.access_token || !tokens.refresh_token) {
      console.error("[fathom] incomplete token response");
      return NextResponse.redirect(
        new URL(connectorsPath(workspaceId, { error: "no_access_token" }), appOrigin),
      );
    }

    const expiresInMs = Math.max(0, (tokens.expires_in ?? 3600) * 1000);
    const expiresAt = new Date(Date.now() + expiresInMs).toISOString();

    // Best-effort fetch of the connected user's email for the Settings UI.
    let connectedEmail: string | undefined;
    try {
      const meRes = await fetch(`${FATHOM_API_BASE}/users/me`, {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      });
      if (meRes.ok) {
        const me = (await meRes.json()) as {
          email?: string;
          user?: { email?: string };
        };
        connectedEmail = me.email ?? me.user?.email;
      }
    } catch (err) {
      console.error("[fathom] users/me fetch failed:", err);
    }

    const accessToken = cookieStore.get("access_token")?.value;
    if (!accessToken) {
      return NextResponse.redirect(new URL("/login", appOrigin));
    }

    const storeRes = await fetch(
      withConnectWorkspace(`${INTERNAL_API_URL}/api/connectors/fathom/store-credentials`, workspaceId),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          fathomTokens: {
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token,
            expiresAt,
          },
          email: connectedEmail,
          // Reconnect a workspace-owned instance re-points the existing row;
          // otherwise connect / add-another. Mutually exclusive.
          ...(instanceId
            ? { instanceId }
            : { createNew, label: createNew ? connectedEmail : undefined }),
        }),
      },
    );

    if (!storeRes.ok) {
      console.error("[fathom] store credentials failed:", await storeRes.text());
      return NextResponse.redirect(
        new URL(connectorsPath(workspaceId, { error: "store_failed" }), appOrigin),
      );
    }

    // Thread the minted/reconnected instance UUID back to the connectors
    // page — the auto-expose must act on THIS instance, and a bare slug is
    // ambiguous once the provider has a second account.
    const stored = (await storeRes.json().catch(() => ({}))) as {
      connectorInstanceId?: string;
    };

    const resumedPath = await completeConnectorAuthorizationAfterOAuth({
      accessToken,
      workspaceId,
      continuation,
      provider: "fathom",
      connectorInstanceId: stored.connectorInstanceId,
    });
    if (resumedPath) return NextResponse.redirect(new URL(resumedPath, appOrigin));

    return NextResponse.redirect(
      new URL(
        connectorsPath(workspaceId, {
          connected: "fathom",
          instance: stored.connectorInstanceId,
        }),
        appOrigin,
      ),
    );
  } catch (err) {
    console.error("[fathom] callback error:", err);
    return NextResponse.redirect(
      new URL(connectorsPath(workspaceId, { error: "unexpected" }), appOrigin),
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

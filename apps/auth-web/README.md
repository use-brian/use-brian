# Outpost Auth Portal

Customer-owned primary authentication for multi-user Outpost deployments.
It provides email magic-link/OTP sign-in, invitation acceptance, token refresh,
logout, and `/health`. It does not contain marketing, billing, onboarding,
Google/Telegram login, or product UI.

## Development

```bash
INTERNAL_API_URL=http://127.0.0.1:4000 \
AUTH_PORTAL_URL=http://localhost:3005 \
AUTHED_APP_URL=http://localhost:3003 \
pnpm --filter @use-brian/auth-web dev
```

Production additionally requires a shared cookie suffix containing the portal
and app origins. Prefer a dedicated namespace:

```bash
INTERNAL_API_URL=http://127.0.0.1:4000
AUTH_PORTAL_URL=https://auth.brian.customer.example
AUTHED_APP_URL=https://app.brian.customer.example
COOKIE_DOMAIN=.brian.customer.example
TRUST_PROXY_HEADERS=true
```

Single-level hosts such as `auth.example.com` and `app.example.com` also work
with `COOKIE_DOMAIN=.example.com`. Use this only when all subdomains are trusted:
the cookie is shared across the entire domain. Public suffixes (including private
hosting suffixes such as `.github.io`) are rejected. Public origins must use HTTPS.

The API runs with `USEBRIAN_EDITION=outpost`. Configure
`OUTPOST_AUTH_BOOTSTRAP_EMAILS` for the initial administrator. Existing users
and recipients of live workspace invitations can then sign in; arbitrary new
email addresses receive the same no-enumeration response but no credential.
Set `TRUST_PROXY_HEADERS=true` only when the ingress removes client-supplied
`CF-Connecting-IP`, `X-Real-IP`, and `X-Forwarded-For` values before adding its
own trusted value.

Email and one discovery-based OIDC connection are independently controlled.
Email defaults on and OIDC off:

```bash
OUTPOST_AUTH_EMAIL_ENABLED=true
SMTP_HOST=smtp.customer.example
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=auth@customer.example
SMTP_PASSWORD=<smtp-password>
EMAIL_FROM_ADDRESS=auth@customer.example
OUTPOST_AUTH_OIDC_ENABLED=false
OUTPOST_OIDC_ISSUER_URL=https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client-id
OUTPOST_OIDC_CLIENT_ID=client-id
OUTPOST_OIDC_CLIENT_SECRET=client-secret
OUTPOST_OIDC_PROVIDER_NAME=Cloudflare Access
OUTPOST_OIDC_ALLOWED_ENDPOINT_ORIGINS=
OUTPOST_OIDC_EMAIL_VERIFICATION=claim
OUTPOST_OIDC_SUBJECT_IDENTITY_ENABLED=false
OUTPOST_OIDC_ENROLLMENT_MODE=invite_only
OUTPOST_OIDC_WORKSPACE_MAPPINGS=
OUTPOST_AUTH_BRIDGE_SECRET=<at-least-32-random-characters>
```

To restrict sign-in to specific mailbox domains, set
`OUTPOST_AUTH_ALLOWED_EMAIL_DOMAINS=example.org,example.net` on the API.
The list matches exact domains. Add each permitted subdomain separately.
The API checks the domain before sending sign-in mail and again when issuing
a session. Configure the mail relay to deliver from `EMAIL_FROM_ADDRESS`.

Set `OUTPOST_OIDC_SUBJECT_IDENTITY_ENABLED=true` only when the provider may
omit email and its stable `(issuer, sub)` identity should be allowed to create
an account without email-based bootstrap or invitation admission.

Set enrollment mode to `mapped` to admit verified email domains or exact values
from a configured ID-token group claim and join matching users to configured
workspaces as members. The mapping value is versioned JSON; see
`docs/architecture/platform/auth.md` in the platform repository for its schema.

For Cloudflare, create an Access for SaaS application using OIDC and register
`$AUTH_PORTAL_URL/api/auth/oidc/callback`. A self-hosted Access application's
`Cf-Access-Jwt-Assertion` is a different integration and is not accepted here.

### Verified email for an external application

Configure `BRIAN_VERIFIED_EMAIL_REDIRECT_URIS` on the Brian API with the application's exact HTTPS callback. Separate multiple callbacks with commas. The Brian API serves the authorization, consent, token and verified-email endpoints under `/api/external-services/verified-email/oauth/`. The Brian web app serves the consent screen. Set the normal web app, API and primary sign-in URLs so a browser can travel between them.

A signed-in account with a verified mailbox can approve this request without a workspace membership. Google, email-code, magic-link and OIDC sign-ins record evidence only when the proven address matches the Brian account email. Each code uses S256 PKCE and expires in two minutes. The resulting token can disclose the verified mailbox once within sixty seconds. It carries no workspace or application permissions. Remove a callback to stop future exchanges and disclosures.

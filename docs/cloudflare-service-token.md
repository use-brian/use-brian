# Cloudflare Access service tokens

For an OSS custom HTTPS/MCP connector protected by Cloudflare Access, choose
**Cloudflare Access service token** as its authentication option and enter the
service token's client ID and client secret. The pair is stored in encrypted
connector credentials, never in `config` or `preflightHeaders`.

The connector sends `CF-Access-Client-Id` and `CF-Access-Client-Secret` on
connection probes, MCP discovery, and tool calls. Configure the Cloudflare
Access application with a **Service Auth** policy that allows that service
token; creating a token alone does not grant access.

## API fields

Use `authType: 'cloudflare_service_token'` with `cloudflareClientId` and
`cloudflareClientSecret` in the custom connector request:

- Creating a connector requires both nonblank values.
- Rotating credentials or changing to this authentication type requires both
  values together; do not send only one half of the pair.
- When editing an existing service-token connector without rotating, omit both
  fields or leave both blank to preserve the stored credentials.

This is a standalone authentication option, not an additional layer over bearer
authentication. Do not combine it with a bearer token or put either credential
in custom headers, URLs, or configuration. Use HTTPS and keep credentials out of
logs and source control.

This documents the OSS connector flow. The hosted `api-platform` custom route is
independent and is not modified by this feature. Apply API database migrations
before using the new credential type.

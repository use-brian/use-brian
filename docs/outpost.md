# Outpost

Outpost is Use Brian running on infrastructure controlled by a customer or
individual. Workspaces, users, permissions and execution history stay in that
installation’s PostgreSQL database. AI requests and external tools can send
data outside the installation. Review the selected providers and the inputs
mapped to each step before running a workflow.

## Choose the provider

The existing OpenAI-compatible endpoint settings work in both editions. Use
these for commercial or hosted services. Set `OUTPOST_CODEX_ENABLED=false`
to omit the subscription controls and runtime entirely.

For eligible local or open-source deployments, the optional integration uses
the same Codex-managed ChatGPT sign-in as Brian v1. OpenAI limits the use of
app-server authentication and directs commercial and hosted services to other
integration options. A private installation alone does not establish
eligibility. Check [OpenAI’s app-server authentication guidance](https://developers.openai.com/codex/app-server/#authentication)
and [Sign in with ChatGPT](https://developers.openai.com/siwc) before enabling it.
Confirm that the account’s plan and permissions cover its intended users.

## Deploy

1. Set `DATABASE_URL` and `USEBRIAN_EDITION=outpost` in the backend environment
   or the root `.env`. The default edition is `hosted`. Outpost requires
   PostgreSQL. A nonempty `K_SERVICE` disables the Codex integration.
2. For the optional subscription provider, include
   `backend/outpost-runtime/package.json` and its lockfile. During packaging,
   run `npm ci --ignore-scripts --prefix backend/outpost-runtime` from the
   repository root on the target platform. Keep the platform-specific optional
   dependency. The Go server resolves the native app-server binary when
   started from the repository root or `backend/`. An absolute
   `OUTPOST_CODEX_BINARY` can point to the packaged binary in a different
   layout. Version 0.171.0 is pinned to the reviewed v1 protocol and tool
   configuration. No global Codex install or terminal login is needed.
3. Run one API instance per subscription directory. Provide a persistent,
   writable, owner-only directory (Unix mode 0700) outside web assets and
   source control. `OUTPOST_DATA_DIR` takes an absolute path and defaults to
   `~/.usebrian/v2/outpost`. This directory contains the selected model and
   a private `codex-home/` where Codex stores and refreshes credentials.
   Treat the whole directory as a secret. Never point it at a personal
   Codex configuration or reuse it across customers.
4. Follow the [local setup](../README.md#local-development). The backend binds
   to 127.0.0.1:8080. Serve the built frontend and proxy `/api/` through
   the same origin over HTTPS for remote access. Preserve the request host
   and forward authorization headers. For single-user remote access, use a
   private tunnel to loopback or [configure request signing](../README.md#signature-verification).
   For a shared deployment, [set up workspace administrators](permissions.md)
   locally before allowing remote access. Preserve forwarding headers on
   public proxies so remote clients cannot appear to be local owners.

## Connect the subscription

1. Open the default workspace (initially **Personal**) and choose **Outpost
   models** from the workspace menu. A local single user can connect directly.
   If this workspace has members, sign in as a workspace administrator.
2. Choose **Sign in with a device code** for a remote server. Open
   **Continue with ChatGPT** and enter the code on the official sign-in page.
   Keep it private. For a server running on the same computer as your browser,
   choose **Sign in on this computer** and continue in the browser.
   A pending attempt can be cancelled and expires after ten minutes.
3. Check the masked account and plan. Choose an available **Shared AI model**
   and select **Save changes**. Signing in by itself leaves routing unchanged.
4. Use **Server settings** to restore endpoint routing while staying connected.
   **Disconnect** signs out of the installation’s Codex session and clears
   the selected model. Changing the provider can interrupt running workflows.

The connection belongs to this installation. Until the default workspace
has members, its owner can manage and use the subscription directly over
loopback or through the signed API. Keep local access private. Other users
of the same computer can also reach a loopback server. After member setup,
only administrators of `default` can manage the connection. Signed-in
members of `default` can use it. Add trusted
workspace IDs to `OUTPOST_CODEX_WORKSPACES` (comma-separated) and restart
to allow their members to use it too. Creating a workspace gives its
administrator no control over the installation. Existing workspace and tag
checks still apply to every built-in tool.

## Routing and recovery

A saved Codex model supplies workflow drafts, Agent actions, the LLM planner
and AI themes. An explicit `WORKFLOW_LLM_URL` or `THEME_LLM_URL` keeps
that feature on its configured endpoint. Model-only or token-only endpoint
overrides apply to endpoint requests. The subscription has its own model
selection and credentials. Chat messages still need a workflow command
to invoke a model.

The provider starts isolated ephemeral read-only turns and disables native
tools. Brian validates and executes selected API and MCP tools. Agent
instructions precede user data. The model sees the inputs and tool results
for the request. Codex handles OAuth, and the browser receives only sign-in
handoff details, masked status, model choices and the preference.

Requests using this subscription are serialized. An unsuccessful Codex call
fails without automatic fallback to another provider. A pending AI run whose
subscription model has changed stays pending during startup recovery. Restore
the original model selection and restart to resume it. Explicit reruns use the
current selection. Account changes on the same model are not versioned.

## Verification

From `backend/`, `TEST_CODEX_RUNTIME=1 go test -race ./internal/codex` checks
the packaged app-server in a temporary directory and runs a synthetic
inference request against loopback. The full Go suite with `TEST_DATABASE_URL`
also checks administrator access, workspaces, model overrides and recovery.
The frontend harness simulates login, device codes, selection and sign-out.
These tests do not authorize a real subscription.

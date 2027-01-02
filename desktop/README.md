# Use Brian v2 desktop

Electron hosts the same Vite build as the web app. It is a client: you still need the Go API, and PostgreSQL for saved work, membership and plugins. The app does not start or bundle those services.

## Start

Use Node 22.12+ with npm. From the repository root:

```sh
npm --prefix frontend ci
npm --prefix frontend run build
npm --prefix desktop ci
# Start the backend in another terminal: cd backend && go run .
npm --prefix desktop start
```

The backend defaults to `http://127.0.0.1:8080`. Set `BRIAN_BACKEND_URL` to another loopback HTTP origin or an HTTPS origin **without** credentials, path, query or fragment before starting. The backend must serve the v2 `/api` routes. For hot reload, run `npm --prefix frontend run dev -- --host 127.0.0.1 --strictPort` on port 5173 and `npm --prefix desktop run dev` instead of start.

## Build and test

```sh
npm --prefix desktop test
npm --prefix desktop run package
```

`package` uses the existing `frontend/dist` build. Rebuild that directory after frontend changes. The output in `desktop/release` is an unpacked app for the current platform, not a signed or notarized installer. Linux needs a graphical session and the usual Electron runtime libraries. Do not disable the Chromium sandbox.

For an optional browser smoke test, first install `frontend` quality dependencies (`npm --prefix frontend run setup:quality`) and Playwright Chromium. Use **only a disposable, local, unsigned test backend with its own PostgreSQL database**. The test creates and retains a synthetic workspace. It exercises the desktop gateway, not the Electron window. It uses a synthetic microphone and stub speech engine, with no Google or Shopify calls.

```sh
BRIAN_TEST_API_URL=http://127.0.0.1:8080 npm --prefix desktop run test:plugins
```

## Boundaries

- The loopback gateway uses `127.0.0.1:47831`. Renderer requests require a per-launch header, stripped before proxying. The Chrome extension relay uses separate pairing credentials. Do not expose the port externally.
- The sandboxed renderer has no Node integration or preload bridge. It loads only local assets and proxies HTTP and WebSocket traffic. Dev and production profiles are separate and partitioned by backend origin. Sign in through the v2 workspace UI.
- Microphone capture requires permission. A compatible browser speech engine is required for live text; Electron distributions may not ship one. Audio and typed transcripts still work. No background capture or system audio.
- This shell does not implement v1 auto-update, embedded browsing, multi-account switching or desktop bridges.

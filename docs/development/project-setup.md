# Frontend setup

Use Brian v2 is a React and TypeScript application using Vite and shadcn/ui with a Go backend. This adoption covers the frontend styling workflow only. The paired skills and [styling guide](../frontend/styling.md) follow the Brian Made frontend pattern, scoped to this app. Keep the existing framework, English UI, API contracts and brand.

Use Node 26.5.0 and npm 11.17.0 to reproduce the local checks. From `frontend/` install the application with `npm ci` and the test workspace with `npm run setup:quality`. The two npm lockfiles keep the app on TypeScript 7 and the ESLint parser on compatible TypeScript 5.9. Quality packages stay out of the production bundle.

| Command from frontend | Purpose |
| --- | --- |
| `npm run check` | Compare lint findings, test positive and negative fixtures, type-check and build |
| `npm run lint:strict` | Check all source files without applying the baseline |
| `npm run test:ui` | Rebuild and run synthetic browser checks without the Go API, database, model or credentials |
| `npm run harness:plan` | [Freeze a styling instruction experiment](../../frontend/quality/benchmark/README.md) without model calls |

The browser tests use Playwright Chromium. Install the pinned browser with `quality/node_modules/.bin/playwright install chromium` when needed. On macOS, the test runner can also use an installed Chrome if Chromium is absent. Results go under `frontend/quality/results/`. Keep private records and real user screenshots out of these directories. CI uploads only synthetic browser evidence.

For interactive development see [local development](../../README.md#local-development) and [workspace setup](../workspaces.md). Vite normally uses 5173 and proxies the Go API on 8080. Use an isolated PostgreSQL database and synthetic accounts for persisted changes. Check the visible outcome before and after a reload. Stop only servers you started. Styling verification requires no deployment, remote push, real credentials or database migration.

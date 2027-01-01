# Repository map

The app has one [Go module](../../backend/go.mod) and one [Vite entry point](../../frontend/src/main.tsx). Start at the feature you want to change.

| Feature | Frontend | Go |
| --- | --- | --- |
| Navigation and workspace selection | [App shell](../../frontend/src/app/shell.tsx), [workspace menu](../../frontend/src/features/workspace/identity.tsx) | [Workspace routes](../../backend/server/workspaces.go), [identity](../../backend/server/identity.go) |
| Membership, teams and tags | [Members](../../frontend/src/features/workspace/members.tsx) | [Members](../../backend/server/members.go), [visibility checks](../../backend/postgres/access.go) |
| Chat and slash commands | [Chat](../../frontend/src/features/chat/) | [Command parsing](../../backend/server/chat.go) |
| Workflows and reusable sequences | [Library](../../frontend/src/features/workflows/library.tsx), [builder](../../frontend/src/features/workflows/builder.tsx), [mappings](../../frontend/src/features/workflows/mappings.tsx) | [Definitions](../../backend/server/definitions.go), [plan resolution](../../backend/runner/plan.go) |
| Runs, history and reruns | [Run form](../../frontend/src/features/workflows/run.tsx), [history](../../frontend/src/features/workflows/history.tsx) | [Events](../../backend/server/events.go), [execution](../../backend/runner/execution.go), [history](../../backend/runner/history.go) |
| AI workflow builder and Agent | [Tool picker](../../frontend/src/features/workflows/tool-picker.tsx), [branches and loops](../../frontend/src/features/workflows/flow-controls.tsx) | [Builder Agent](../../backend/planner/builder_agent.go), [MCP tools](../../backend/planner/builder_mcp.go), [Agent action](../../backend/planner/agent.go) |
| Plugin installation and discovery | [Plugins](../../frontend/src/features/plugins/) | [Registry](../../backend/registry/workspace.go), [plugins](../../backend/plugins/) |
| Page and Office | [File editor and spreadsheet](../../frontend/src/features/files/) | [Items](../../backend/plugins/builtin/items.go), [exports](../../backend/plugins/builtin/export.go) |
| Projects, tasks and CRM | [Records](../../frontend/src/features/records/records.tsx) | [Records](../../backend/plugins/builtin/records.go) |
| Browser | [Chrome pairing](../../frontend/src/features/plugins/browser-connection.tsx) | [Pairing API](../../backend/server/browser_pairing.go), [extension relay and tools](../../backend/plugins/browser/) |
| Workspace themes | [Themes](../../frontend/src/features/themes/) | [Theme API](../../backend/server/themes.go) |
| Outpost and model settings | [Outpost](../../frontend/src/features/workspace/outpost.tsx) | [Deployment](../../backend/server/outpost.go), [model defaults](../../backend/config/models.go), [Codex runtime](../../backend/internal/codex/) |

## Follow a workflow run

1. The [shell](../../frontend/src/app/shell.tsx) opens the workflow library. The run form submits the event through the [HTTP client](../../frontend/src/api/client.ts), which handles credentials, signing and run IDs.
2. [Server routes](../../backend/server/routes.go) authenticate the request and resolve the workspace. The [registry](../../backend/registry/) builds an isolated catalog from the base actions, installed plugins and available model.
3. [Workflow routes](../../backend/server/workflow_routes.go) send events, named runs and reruns to one handler. The [runner](../../backend/runner/) resolves sequence revisions, validates follow-ups and coordinates checkpoints.
4. The [workflow engine](../../backend/workflow/) owns iteration, evaluation and history. [Actions](../../backend/actions/) execute steps and map values. The [PostgreSQL store](../../backend/postgres/run.go) persists progress and claims interrupted runs.
5. [History](../../backend/server/history.go) reads the saved snapshot. The runner reconstructs inputs from the frozen plan so edits to the current definition cannot alter previous runs.

## Where new code goes

- Keep feature-specific UI, types and styles together in [features](../../frontend/src/features/). Use relative imports within a feature and `@/` for app-wide imports.
- Reuse [components](../../frontend/src/components/) for dialogs, pickers and feedback. Keep shadcn primitives in [components/ui](../../frontend/src/components/ui/). [Styles](../../frontend/src/styles/index.css) records the CSS import order. The [styling guide](../frontend/styling.md) covers tokens and UI checks.
- Put a new API or MCP connector definition in [registry/connectors.go](../../backend/registry/connectors.go). Transport adapters live in [tools](../../backend/tools/). Keep plugin behavior in its provider directory.
- Keep Go tests beside the package under test. API and cross-feature tests live in [server](../../backend/server/). The [workflow evaluation harness](../../quality/workflow/README.md) and [frontend checks](project-setup.md) run separately from the app.

# Workspaces and plugins

Brian stores each workspace's workflows, sequences, runs, trigger counts,
themes, plugin installations, files, projects, tasks and CRM records in PostgreSQL. Start the Go API
with [DATABASE_URL](../README.md#postgresql), then start Vite. On first
startup the server assigns existing v2 records to **Personal** (ID
`default`). The original `/api/events`, `/api/tools`, `/api/workflows`
and `/api/sequences` paths still target Personal. Selecting a different
workspace in the browser changes only that browser's requests.

## Workspace identity and profile

Select the workspace icon or name at the top of the sidebar to switch workspaces, create one
or open **Settings**. The menu shows a search field when you have more than
five workspaces. The active workspace has a check mark.

Administrators can rename a workspace and change its pixel landmark using
**Regenerate icon** or **Upload icon**. Removing a custom icon restores the
landmark. Select **Save changes** to share the new name and icon with everyone
in the workspace. Your workspace ID, existing links, audience tags and installed
plugins stay the same.

Select your name at the bottom of the sidebar to edit your display name and
photo. Your profile belongs to this workspace. Workspace administrators
see your name and photo in **Members**. Your account ID remains the identifier
for sign-in, messages, personal tags and workflow events. **Sign out** is in
the workspace menu. Before [member setup](permissions.md#enable-member-access),
the footer shows **Local user** and opens setup.

Choose a PNG, JPEG, GIF, WebP or AVIF file up to 5 MB. The browser crops the
center into a 128 × 128 PNG thumbnail. PostgreSQL stores only that thumbnail.

## Workspace themes

1. Open **Themes** in the sidebar and choose **Generate with AI**. Try
   “Dark forest greens with a soft amber accent.” If no [model is configured](../README.md#appearance),
   use **Pick colors** to choose primary, accent and neutral colors.
2. Save the theme to apply it. Choose **Light**, **Dark** or **System** to change
   how it appears for you. Choose **Default** to restore the original palette.
3. Open the menu beside a shared theme to rename, refine or delete it. For
   instance, ask **Refine with AI** to make the accent more vivid. Refinement
   keeps the theme's name. Changes are shared with the entire workspace.
4. Switch workspaces and reopen **Themes**. Each workspace has a separate
   library of up to five custom themes. Returning restores your selection.
   If a teammate removed your theme, the default palette replaces it on refresh.

The server sends the prompt and, for refinement, the current palette to the
configured model. The prompt is limited to 600 characters. The server stores
the resulting name, description, colors, mood and appearance in PostgreSQL.
The browser uses the v1 palette builder to calculate light and dark colors.

| Method and path under `/api/workspaces/{id}` | Behavior |
| --- | --- |
| `GET /themes` | List shared themes, model availability and workspace limit |
| `POST /themes` | Generate with `{"prompt":"Soft ocean blues"}` or supply a manual `seed` |
| `PATCH /themes/{theme}` | Rename with `{"name":"Tide","version":1}` |
| `POST /themes/{theme}/refine` | Refine with `{"instruction":"Make it dark","version":2}` |
| `DELETE /themes/{theme}` | Remove a theme from this workspace |

Include the current version for edits and deletes to detect stale changes.
A conflict returns HTTP 409. Theme calls use the same workspace membership and
signature checks as other workspace requests.

## Install a plugin

For Feed, Memory, Brain, Knowledge Graph, Skills Library, Google Workspace,
Shopify and the Page recording tools see [Library plugins](library-plugins.md).
They use the same workspace installation controls and MCP endpoint pattern.

Two optional connectors add actions directly to **Workflows**. The
[Browser plugin](browser.md) uses the member’s paired Chrome extension.
Choose **Chrome → Connect Chrome** on the installed Browser card.
[Dispatch Sandbox](../quality/workflow/README.md#external-mcp-evaluation)
connects to a local simulator. Both use the same per-workspace installation
controls. Neither adds a separate app page or a public MCP endpoint.

1. Select **Personal** or open the workspace menu and choose **New workspace** to create **Editorial**.
2. Open **Plugins**. Choose **Install** on Page, Office, Projects & Tasks or CRM. The app appears under
   **Apps** and its actions become available in both editors under **Workflows**.
   Select the MCP tool count on the installed card to see the endpoint and available tools.
3. Open **Page** → **New page** for notes, headings and checklists. Open **Office** →
   **New file** for documents, spreadsheets and presentations. **Download** exports
   Markdown, DOCX, XLSX or PPTX. Each save creates a revision.
4. Open **History** to restore a revision as the latest version. Use **Archive**
   to hide or restore an item. Switch workspaces to see a separate set of files and plugins.

New workspaces start with no plugins installed. Each installation adds one
`workspace_plugins` row with `workspace_id`, `plugin_id` and `installed_at`.
The server already includes the plugin code. Upgrading imports previously
enabled Page and Office settings once. The `plugins` map replaces the old
`providers` flags and the installation routes replace the old settings route.

**Uninstall** removes the row and hides the app. Its MCP endpoint and actions
stop accepting calls, including calls through saved sequences. Reinstalling
restores access to the existing records, files, revisions and workflow definitions.
Navigate to another view or use **Refresh workspace** after another administrator
changes the installation.

## Find a plugin by category

The catalog combines the capability categories of each plugin’s tools.
Use **All categories** or search by name or category. For example, **Sales**
finds CRM before installation. After installation, **12 MCP tools** on its
card shows each action and its categories. A `getDeal` action has `crm`,
`sales` and `data_retrieval`. A `createDeal` action has `crm`, `sales` and
`data_management`. Each planner workflow explicitly selects its tools.

## Projects, tasks and CRM

| Plugin | Record and identifier | Optional fields beyond notes |
| --- | --- | --- |
| Projects & Tasks | Project · `projectId` | Use notes for the brief |
| Projects & Tasks | Task · `taskId` | `projectId`, `status`, `priority`, `due`, `assigneeId` |
| CRM | Company · `companyId` | `domain` |
| CRM | Contact · `contactId` | `companyId`, `email`, `phone` |
| CRM | Deal · `dealId` | `companyId`, `contactId`, `stage`, `amount`, `currencyCode`, `closeDate` |

Each type exposes four tools. For example, `createTask` takes a required
`title` and optional `tag`, `notes` and task fields. It returns the saved
record, including `id`, `taskId`, `tag`, `version` and `updatedAt`.
`listTasks` accepts `query` and `offset` and returns up to 100 records in
`items`. Use `getTask` with `taskId` and optional `version`. Use `updateTask`
with `taskId`, `expectedVersion` and the fields to change. Other record
types follow the same naming pattern, including `listCompanies`.

Tasks start in **To do**. Deals start at **Lead** and support qualified,
proposal, negotiation, won and lost stages. Use YYYY-MM-DD dates and a
decimal string for deal amounts. Linked records must share one audience.
Title and encoded record fields together are limited to 6,400 bytes.
This port covers core record management. It does not import v1 data,
run task agents, emit task status triggers or connect external sales systems.

## Create and run workflows

With Page installed, open **Workflows** → **New workflow**. Name it `write-notes`,
choose `renderPage` and select **Create workflow**. Choose **Run**, fill in
`title` and `text`, then select **Run workflow**. Open **Page** to see the new item.

For a reusable Office workflow, install Office and open **Workflows** → **New sequence**.
Name it `make-file`, select `createOfficeArtifact` and add `getOfficeArtifact`.
Save it and select `@make-file` as an action in a new workflow. When running it,
enter a title, choose a family and add text. The second action reads the file
created by the first. Open **Office** to see it.

## Use a Page in an Office workflow

Install both plugins. In a new workflow, add `trim`, `renderPage`, `exportPage`
and `createOfficeArtifact` in that order. On step 4, use **Map field** three times.

| Source step | Source field | Destination |
| --- | --- | --- |
| 3 | `markdown` | `text` |
| 2 | `title` | `title` |
| 1 | `family` | `family` |

Save and run. Enter the `text` and use **Add event field** to add `title`
and `family` as strings. Set `family` to `document`. The workflow creates a
Page and an independent Office document containing the exported Markdown.
To map nested values in other workflows, select **Path** and use a pointer
such as `/rows/0/id`. Use **Follow-up workflows** to choose a saved workflow
for success or failed evaluation. Selecting a cron job trigger restricts
incoming events. Scheduling still requires an external source.

The workflow engine invokes the same Go handlers as the MCP transport.
No external MCP process, credentials or JSON action configuration file
is needed for these two providers. A workflow supplies the declared fields
from its step input. Other fields from the previous step are ignored.
Direct MCP calls reject undeclared arguments. No tool can choose its own
workspace. Choose individual API and MCP tools under **Allowed tools**.
The standalone planner uses `allowedTools` and each Agent uses its own entry
in `agentTools`. These lists limit what the model can see and call. A missing
plugin blocks workflows that selected its tools until you reinstall it or
edit those workflows.

## API and access model

| Method and path | Behavior |
| --- | --- |
| `GET /api/workspaces` | List accessible workspaces with names, plugin flags, optional `iconSeed` and optional base64 PNG `icon`. |
| `POST /api/workspaces` | Create locally with `{"name":"Editorial"}`. Signed-in creation also requires `adminId` and returns a new, independent token. |
| `GET /api/workspaces/{id}` | Read the selected workspace and installed plugins. |
| `PUT /api/workspaces/{id}` | Replace workspace appearance with `name`, `iconSeed` and `icon` (administrator). |
| `GET /api/account/profile` | Read the authenticated account’s display name and optional thumbnail. |
| `PUT /api/account/profile` | Replace your own `displayName` and `avatar`. Send null for either image field to remove the image. Both endpoints accept square base64 PNGs up to 128 pixels per side. |
| `GET /api/workspaces/{id}/plugins` | List built-in plugins with categories, installation state and tool counts. Filter by capability with `?category=sales`. |
| `PUT /api/workspaces/{id}/plugins/{plugin}` | Install an ID returned by the catalog, e.g. `page`, `office`, `projects`, `crm`, `feed`, `memory`, `brain`, `graph`, `skills`, `shopify`, `google` or `browser`. No body required. Repeating the request preserves the installation timestamp. |
| `DELETE /api/workspaces/{id}/plugins/{plugin}` | Uninstall and keep the content. Both operations return the updated workspace. |
| `GET /api/workspaces/{id}/actions` | List available named actions for the editor, including installed plugin tools. |
| `/api/workspaces/{id}/events`, `/workflows`, `/sequences`, `/tools` | Use the [standard API](../README.md) with the workspace prefix in place of `/api`. |
| `POST /api/workspaces/{id}/mcp/{plugin}` | Stateless Streamable HTTP. Uninstalled plugins return 403. |

Use a Streamable HTTP MCP client with JSON responses and no standalone
SSE connection. Send `tools/list` to an installed plugin's endpoint for discovery.

`tools/call` takes `params.name` and `params.arguments` and returns
`result.structuredContent` plus a text representation. Check `result.isError`
before using the result. Discovery includes input and output schemas.
The workflow catalog groups tools by provider and by capability.

**[Visibility tags](permissions.md)** control personal, team and
workspace data. Local development starts with shared workspace access.
Choose **Set up members** in the sidebar, then open **Members** in the workspace menu to manage the roster.
Use that workspace’s bearer token for its API and MCP requests. The workspace menu lets you sign in to another workspace with a separate token. Installing or removing a plugin requires workspace admin
access. The optional `send_email` and `lookup_contact` actions use server-wide credentials.
Google Workspace and Shopify require a [member-specific connection](library-plugins.md#server-side-connections).

When `WORKFLOW_SIGNING_SECRET` is configured, sign all workspace and account API
requests, including MCP requests and scoped tool discovery, with the
[method, escaped path and body](../README.md#signature-verification).
The browser requests the secret and keeps the signing key in memory until
reload. External MCP clients need a transport that signs each request.
The legacy `/api/tools` catalog requires default workspace membership when Personal has users.

## Tool reference

New items have version 1. For files pass `pageId` or `artifactId`. For other records use the ID listed above.
Read a specific revision by passing `version` to a read or export tool.
Every edit, restore and archive change requires `expectedVersion` equal
to the current version. On conflict, read the latest revision and reconcile
changes before retrying. A list or history call returns up to 100 summaries,
newest first. Use `offset` for the next batch.

| Page action | Input and effect |
| --- | --- |
| `listPages` | Optional `query` and `archived`. Returns `items`. |
| `renderPage` | `title` and either `text` or `page`. Returns `pageId`, `page`, `version` and rendered `text`. |
| `getCurrentPage`, `getBlock` | Read the page, or pass `blockId` for one block. |
| `getSection`, `getBlockRange` | Pass `headingId` for a heading and its descendants, or `fromBlockId` and `toBlockId` for an inclusive span. |
| `patchPage` | Supply a new `page`, a title, or atomic `ops`. |
| `exportPage` | Returns `markdown`. |
| `getPageHistory`, `restorePageVersion` | Read `versions` or restore a selected `version`. |
| `changePageLifecycle` | Set `archived`. |

A `page` has an optional `icon` and ordered `blocks`. Blocks have stable
IDs, `kind` and optional `text`. Supported kinds are `text`, `heading`
(`level` 1–4), `quote`, `callout`, `code`, `divider`, `to_do` (`checked`),
`bulleted_list_item` and `numbered_list_item`. For example, a patch can
insert a block and refer to it before the server assigns a permanent ID.

```json
{
  "pageId": "replace-with-page-id",
  "expectedVersion": 1,
  "ops": [
    {"op":"add","after":"start","block":{"id":"tmp-task","kind":"to_do","text":"Send notes"}},
    {"op":"edit","blockId":"tmp-task","patch":{"checked":true}}
  ]
}
```

The response contains `idMap` for `tmp-` IDs. Other operations include
`move` with `blockId` and `after`, `delete` with `blockId`, `setTitle`
with `title` and `setIcon` with `icon`. An anchor can be `start`, `end`
or a block ID. Invalid operations reject the complete patch.

| Office action | Input and effect |
| --- | --- |
| `listOfficeArtifacts` | Optional `query` and `archived`. Returns `items`. |
| `createOfficeArtifact` | `title`, `family` and either `text` or `snapshot`. Returns `artifactId`, `version`, `snapshot` and rendered `text`. |
| `getOfficeArtifact`, `reviseOfficeArtifact` | Read a file or replace its content or title. Family stays fixed. |
| `getOfficeHistory`, `restoreOfficeVersion` | Read `versions` or restore a selected `version`. |
| `changeOfficeLifecycle` | Set `archived`. |
| `exportOfficeArtifact` | Returns `filename`, `mimeType` and `base64` for the native file. |

| Family | Example snapshot |
| --- | --- |
| `document` | `{"text":"Launch notes"}` |
| `spreadsheet` | `{"worksheets":[{"name":"Budget","rows":[["Units",42],["Ready",true]]}]}` |
| `presentation` | `{"slides":[{"title":"Plan","body":"Review the dates"}]}` |

## Persistence and limits

Each built-in write saves the head and an immutable revision together.
A workflow step records its run, attempt and step key with that revision.
If interrupted before checkpointing, recovery reuses the committed write,
including any temporary block ID mapping. Explicitly submitting a new
event or direct MCP request starts a new operation. A pending fixed plan
that needs a missing plugin stays pending during startup. Reinstall the plugin
and restart to retry recovery.

The v2 port follows the workspace module flags, Page block operations
and Office artifact revisions in `use-brian`. It uses a smaller Go content
model with a 384 KiB stored content limit per revision and a 1 MiB tool
result limit. It does not migrate v1 content or include real-time
collaboration, nested subpages, live data blocks, rich Office styling,
formula calculation, native file import, templates, AI file generation,
classification, or PDF sessions. See the [provider code](../backend/plugins/builtin/)
and [integration tests](../backend/server/workspaces_test.go).

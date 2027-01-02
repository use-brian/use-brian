# Visibility tags

Each record has one audience within its workspace. In a workspace named
**use-brian**, Hinson and Alex belong to Engineering. Lee belongs to Operations.

| Audience shown in Brian | Stored tag | Hinson | Alex | Lee |
| --- | --- | --- | --- | --- |
| Hinson · Only you | `personal:Hinson` | Yes | No | No |
| Engineering · Team | `team:Engineering` | Yes | Yes | No |
| use-brian · Everyone | `workspace` | Yes | Yes | Yes |

Members may belong to multiple teams. Team names and account IDs are
case-sensitive. The prefixes keep a person and a team with the same name
distinct. Workspace ID is always a separate constraint, so Engineering in
another workspace has no access to these records.

## Enable member access

Each workspace owns its users, departments, profiles, administrator roles and
tokens. The same user ID in two workspaces describes two independent users.
A department is a team within one workspace. A user may join several teams.

1. Select the **use-brian** workspace and choose **Set up members**. Enter
   `Hinson` and choose **Create administrator**. This changes access only in
   **use-brian**. Other workspaces keep their own access settings.
2. Copy the new token and save it privately. Brian signs you in to **use-brian**.
3. From the workspace menu, open **Members** and choose **Add member**.
   Create Alex and Lee separately and give each person their own token privately.
4. In **Members → Teams**, choose **Add team**. Name the team Engineering,
   select Hinson and Alex and save. Create Operations and select Lee.
   You can also select existing teams when adding or editing a member.
5. Open a team to change its members. An empty team keeps its name and shared
   records. Joining gives access to all records already shared with that team.
   Changes apply on the next request and when a run resumes.
6. Select a member to edit roles or remove access. At least one administrator
   must remain. Removing someone revokes their token and reserves their ID to
   protect personal history. Existing records remain in place.

Before setup a workspace is open for local development. Unsigned setup accepts
direct local requests only. Review workspace-wide items before adding people.
Administrators manage users, teams and plugins within their workspace. They
cannot read another person's private records just because they administer it.

## Tokens and connected clients

The workspace menu lists unconfigured workspaces in local mode. Select **Sign
in to a workspace** and enter a token to open the corresponding workspace.
A signed-in session sees only its own workspace. Choose **Sign in to another
workspace** to use that workspace's token, or sign out to return to local mode.
Creating a new workspace while signed in requires a new administrator ID and
returns an independent token. Save the token before continuing.

Select your name in the sidebar to open **My profile**, then choose **Replace
my token** to issue a replacement. The old token stops working in that workspace.
Update clients using it. Administrators cannot retrieve or replace another
member’s token. There is no automated lost-token recovery.

PostgreSQL stores a digest. The browser keeps the token in memory until
sign-out or reload. HTTP and MCP clients send `Authorization: Bearer <token>`.
The optional [request signature](../README.md#signature-verification)
remains an additional check. Event `metadata.user` never grants access.

The server migrates older profiles and team assignments by workspace.
Single-workspace tokens still work. If your old token opened several workspaces,
enter it at sign-in and choose **Replace shared token**. Save all the new tokens
before continuing. The old token works only for that one-time exchange
(`POST /api/account/exchange` with an empty object) and then expires.
Update connected clients with the token for their target workspace.

### Workspace management API

Use the prefix `/api/workspaces/{id}`. Setup takes `{"id":"Hinson"}` at
`POST /setup`. Administrators list and create users at `GET /members` and
`POST /members`, then edit or remove a user at `PUT /members/{user}` or
`DELETE /members/{user}`. Each user has an ID, a list of team names and
an administrator flag. Account linking is unavailable.

`GET /teams` lists department names. `POST /teams` creates a department and
`PUT /teams` replaces its membership. Both take a body like
`{"name":"Engineering","members":["Hinson","Alex"]}`. Send an empty list
to keep the team with no members. The server checks every user in this workspace
and applies the entire change in one transaction.

## Create and view records

Open **New page** or **New file** and choose **Visible to**. New content
defaults to the signed-in member's personal tag. In each installed app every item
shows its audience. Archive, history, restoration and export all use the
same audience. A member who can view a shared item can also edit it.
Editing cannot change the tag or expose private revision history.
A task can link to a project with the same tag and can be assigned to a
workspace member in that audience. A contact, company or deal can only
reference records in its own workspace and audience. Categories help users
find tools and have no effect on access.

Use **Allowed tools** to select which API and MCP tools the model can
see and call. Each **Agent (LLM)** step starts with no tool access.
The standalone **LLM planner** requires at least one tool. A reusable
sequence brings its own Agent selections into every workflow that uses it.
Selected tools can run without confirmation. Their results go to the model.
Each follow-up has its own list.
Tool selection grants no extra access to records. A saved workflow caller
cannot change its selection through event data or metadata. Members who can
create workflows or submit inline events can choose tools for those plans.
See [LLM tool selection](../README.md#optional-llm-tool-selection).

For clients, `GET /api/workspaces/{id}` returns `member`, `admin` and
`tags`. Use one of those tags on a new workflow, sequence or incoming
event, or in the MCP arguments to `renderPage` or `createOfficeArtifact`.
An omitted tag selects personal visibility for members. In local mode only
`workspace` is valid. An integration can submit this example to
`POST /api/workspaces/{id}/events`. Engineering members can read it in
**Chat** → **Incoming events** or through `GET /api/workspaces/{id}/messages`.

```json
{
  "trigger": "message",
  "tag": "team:Engineering",
  "action": "trim",
  "data": {"text": "Review the release checklist"}
}
```

**Incoming events** shows the original `data.text` of incoming authenticated
message events, including failed runs. It uses the authenticated sender,
tag, run ID and time. The endpoint returns 50 at a time, newest first.
Use `?offset=50` for the next batch. It excludes workflow follow-ups,
unsigned local identities, tool outputs, metadata and internal run history.
This remains a read-only view of incoming events.

**Chat** stores notes and explicit slash commands separately from that event feed. `GET /api/workspaces/{id}/chat?tag=...&offset=0` returns up to 50 posts for one allowed tag, newest first, plus visible message-compatible workflow names. `POST /api/workspaces/{id}/chat` accepts only `text` and an optional `tag`. Omitting the tag uses the personal audience after setup or everyone before setup. The server resolves identity and workspace membership on each request. Plain notes create no run. A command and its run are recorded together using the same audience. A command that sends `data.text` also appears in the authenticated event feed. Rerunning from history does not add another slash command.

Everyone in the selected audience can read the submitted arguments and inspect the resulting run. Review the audience before sending. Drafts stay in memory for the current tab, separate for each workspace, member and tag. The open chat refreshes periodically.

**Execution history** shows run details to everyone covered by the run's
tag. This includes original event data, intermediate action inputs and
outputs, and Eval feedback. Before member setup local runs receive the
workspace tag. Review these records before granting access to others.

A [rerun](../README.md#rerun-from-history) keeps the source run's tag and trigger.
The server records the current caller as the actor. Editing the event's user
metadata grants no additional access. The caller must be able to view the
source run and invoke the current named workflow and its dependencies.

A workflow definition and its invocations have independent audiences.
Members can invoke a shared workflow privately. A run's top-level `tag`
determines its message visibility, counter and built-in plugin access.
Set it explicitly to work with a team or workspace item. Built-in actions
read and write only within that tag, including when an LLM selects the
tool. Direct MCP requests can read across the caller's allowed tags.
Retry and follow-up runs retain the original actor and audience.
Recovery checks current membership before claiming the run. A revoked
run remains pending. Saved workflow and sequence names stay unique within
a workspace, so a create may conflict with a name hidden from the caller.
Referenced definitions must also be visible to the invoking member.

## Database design and migration

The server verifies the token and resolves the workspace membership
once per request. It builds an array of personal, team and workspace tags
and uses the following filter on resource queries.

```sql
WHERE workspace_id = $1 AND tag = ANY($2::text[])
```

The [schema](../backend/postgres/schema.sql) indexes workspace and tag
together. There is one membership row per member and workspace. Adding a
team member does not update old items. Revisions inherit their item's tag
and iteration history inherits the run's tag. Filtering is enforced in Go
and SQL queries. Direct database users retain their database privileges.

Existing v2 data predates verified ownership and receives `workspace`
visibility. Review that data before adding members. Old anonymous message
payloads stay out of the new message view. The legacy `/api` paths use the
same membership checks for the default workspace. Health remains public.

Tags cover local records. Server-wide integrations, credentials and data
sent to external tools or language models remain the operator's responsibility.
See [permission tests](../backend/server/permissions_test.go) for the visibility matrix,
forged identity checks, cross-workspace access and revocation during recovery.

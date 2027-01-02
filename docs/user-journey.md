# User journey · From a support message to a delivery receipt

[Product requirements](prd.md) · [Setup and API guide](../README.md) · [Workspace themes](workspaces.md#workspace-themes) · [Workspace and content journey](workspaces.md#install-a-plugin)

A support team needs to preview the subject and ticket ID that a downstream
receiver will see. The team wants the same formatting on every submission
and a way to tell a refusal from a lost connection.

**The journey ends when the caller can account for the delivery and any
follow-up.** An HTTP 200 from the workflow API alone cannot answer that question.

This walkthrough uses the current API. One person can perform all three
roles. This example uses Personal. To repeat it in another workspace,
replace the `/api` prefix with `/api/workspaces/{id}` throughout the example.

| Stage | Person and intent | What they do | Evidence they can move on |
| --- | --- | --- | --- |
| Prepare | Operator wants a safe test environment | Connect PostgreSQL and point `notify` at a test receiver | A library read works and the receiver is under team control |
| Build | Author wants one formatting rule | Save a sequence and reference it in two workflows | Each definition returns its own name and version |
| Preview | Author wants to check the outgoing fields | Run the workflow that contains only the shared sequence | The final result contains the ticket ID and normalized subject |
| Deliver | Integration developer wants a dependable submission | Send an event to the delivery workflow and retain the run ID | The caller can distinguish acceptance, rejection and an execution error |
| Investigate | Operator wants to avoid duplicate delivery | Trace the parent, any child and the receiver's receipt | The operator knows which step committed and whether a retry is safe |
| Change | Author wants one edit to reach both consumers | Update the sequence with the version just read, then rerun both workflows | New runs use the edit. Existing runs keep their resolved steps |

## Build in the browser

Open **Workflows** to search workflows and sequences together. Use the filters to see one type. Choose **New sequence** to save a chain, then **New workflow** to reference it by `@name`. Use **Map field** to rename outputs or read a nested value.
Select **Run** to supply a test event and inspect the result. Built-in text
actions work immediately. For content actions, the administrator first
opens **Plugins** and installs Page or Office in this workspace. Follow the
[Page and Office examples](workspaces.md#create-and-run-workflows) to
create files and verify that removing a plugin blocks dependent actions.

## Prepare a workflow with AI

1. With the [workflow model configured](../README.md#build-with-ai), open **Workflows → Build with AI**. Choose an audience and enter “Summarize each incoming message in one sentence, then uppercase the summary.”
2. Select **Generate draft**. Review the trigger, actions, **Agent Instruction** and field mappings. Edit the workflow name to `brief`. Closing the draft leaves the library unchanged.
3. Select **Create workflow**. Open **Chat** and send `/brief The release is ready for testing. The team will review it tomorrow.`
4. Open **View execution details** to compare the Agent input and output with the final text. The earlier drafting run is separate from this execution.

## Allow an Agent to read a Page

1. Install **Page** in the workspace and prepare a test page whose contents can be shared with the configured model.
2. Create a workflow named `read-title` with a Message trigger. Choose **Agent (LLM)** for action 1.
3. Enter “Read the supplied pageId and return its title” in **Agent Instruction**. This starts the system message. Under **Allowed tools**, select only `getCurrentPage`.
4. Add an `uppercase` action. Save the workflow and run it with the page’s ID in a `pageId` field.
5. Inspect execution details. The Agent receives the ID and can read the Page. The next action receives the Agent’s text and returns the uppercase title. Other Agents in the workflow start with no tool access.

## Track work and sales

1. In **Plugins**, filter by **Task management**. Install **Projects & Tasks** once. Create a project and choose the Engineering team under **Visible to**.
2. Open **Tasks** and create a task with the same audience. Select the project, set a priority and due date, and assign it to an Engineering member. Mark it **Done** and check the project’s progress.
3. Filter plugins by **Sales**. Install **CRM** separately. Create a company and contact, then link both to a new deal. Update the stage as the sale progresses.
4. For a workflow, chain `createProject` and `createTask`. In the second action map step 1’s `id` to `projectId` and `title` to `title`. Run it with a title, then inspect the linked task and the execution history.

## Rerun a previous event

1. Open **Workflows → Execution history** and select an execution. Choose **Rerun**.
2. Review the event data and metadata. For example, after a three-iteration
   `demo` run with default inputs, enter `{"demoTarget":4}` in **Event data**.
   Leave **Event metadata** unchanged to keep the user and original timestamp.
3. Choose **Start new run**. Check that the new demo completes in two iterations.
   Follow **Rerun of** to verify the source still shows three.
4. To repeat a run unchanged, use **Restore original input** if needed and
   start the new run. Review external effects first. Each rerun may send
   another notification or create another file.

## Invoke a saved workflow from Chat

Open **Chat**, choose the audience and type `/`. Select a visible workflow, add text or structured input, then send. With a saved `eval-check` demo workflow, send `/eval-check` and choose **View execution details** to inspect its iterations. Return to **Chat** using the back button. Posting ordinary text stores a message without taking action.

## Who can see a message?

The first administrator opens **Set up members** in the sidebar, saves the
one-time token and opens **Members** in the workspace menu to add Alex.
Under **Teams**, they create Engineering and select Hinson and Alex. They can choose **Settings** in that menu to rename the
workspace and regenerate or upload its icon. Each member opens their own
[profile](workspaces.md#workspace-identity-and-profile) from the sidebar
footer to edit the name and photo shown in that workspace.
In a [workspace with member accounts](permissions.md), Hinson signs in
and opens **Chat**. A message submitted without a tag appears only
for Hinson. Another submitted with `team:Engineering` appears for all
engineers. One submitted with `workspace` appears for every member,
including people outside Engineering. The same audiences are available
under **Visible to** when creating a Page or Office file. A shared
workflow can process a private message without publishing the result.

## 1. Prepare the environment

The operator follows the [local setup](../README.md#local-development) and
sets `DATABASE_URL`. The app opens on **Plugins** with a workspace selector.
Use `GET /api/sequences` to check the library separately. A 503 here means
the team should check PostgreSQL before trying to save anything.

The examples below use a clean database and synthetic data. Send the JSON
blocks as request bodies. For signed deployments, follow the
[signature guide](../README.md#signature-verification). Before saving the
delivery workflow, set `WORKFLOW_NOTIFY_URL` to a **test receiver** and
restart the backend. Running delivery makes a real HTTP POST.

## 2. Define the formatting rule once

The author saves `ticket-label` with **POST `/api/sequences`**.

```json
{
  "name": "ticket-label",
  "actions": ["trim", "uppercase"],
  "inputMappings": {
    "2": {
      "text": {"step": 1, "field": "text"},
      "ticketId": {"step": 1, "path": "/tickets/0/id"}
    }
  }
}
```

`trim` preserves other fields. The mapping selects only the trimmed text and
the first ticket's ID for `uppercase`. Step numbers start at 1. Array indexes
start at 0. The author receives version 1 and can now use `@ticket-label`
without creating a wrapper workflow.

Next, the author submits each of these definitions separately to
**POST `/api/workflows`**, in the order shown. Saving them runs no actions.

**Preview** lets the author check the transformation without making a delivery.

```json
{"name":"preview-ticket","trigger":"message","actions":["@ticket-label"]}
```

**Record a refusal** uses the built-in counter for this example. The counter
is shared by trigger type and visibility tag within a workspace, so its total can include
other message workflows in Personal.

```json
{"name":"record-refusal","trigger":"message","action":"count"}
```

**Deliver** uses the same formatting rule and starts a separate workflow
only if the final evaluation returns false.

```json
{
  "name": "deliver-ticket",
  "trigger": "message",
  "actions": ["@ticket-label", "notify"],
  "onFailure": "record-refusal"
}
```

If the last save fails, check that `notify` is enabled, the sequence exists
and the target workflow accepts the same trigger. The API checks these
dependencies before it permits execution.

## 3. Preview before sending

The author sends this event to **POST `/api/workflows/preview-ticket/run`**.

```json
{
  "trigger": "message",
  "data": {
    "text": "  Printer offline  ",
    "tickets": [{"id":"T-42"}],
    "internalNote": "Example only"
  },
  "metadata": {"user":{"id":"agent-7"}}
}
```

The author checks the final `result` against the intended outgoing data.

```json
{"text":"PRINTER OFFLINE","ticketId":"T-42"}
```

The intermediate `steps` and database history can still contain
`internalNote`. The receiver will get the final data inside an event with
the trigger, timestamp and optional user ID. The mapping limits the fields
sent downstream. It does not erase earlier data.

**If the ticket list is empty**, the path cannot resolve. The API returns
400 before the receiving action runs. Fix the event or mapping and preview
again. In this example no notification has been attempted.

## 4. Deliver and interpret the outcome

The message consumer sends the same event to
**POST `/api/workflows/deliver-ticket/run`**. It records
`X-Workflow-Run-ID` and the returned workflow version. Alternatively it can
include `"workflow":"deliver-ticket"` in the body sent to `POST /api/events`.
Choose one route per submission. Each submission creates a new run.

```mermaid
flowchart TD
    A[Message consumer sends a ticket] --> B[Run ticket-label]
    B --> C{Can the fields be mapped?}
    C -->|No| D[Correct the input before delivery]
    C -->|Yes| E[Notify the test receiver]
    E -->|HTTP 2xx| F[Eval passes and delivery ends]
    E -->|Other HTTP status| G[Eval returns false]
    E -->|Transport error| H[Check the receiver before resubmitting]
    G --> I[Commit failed parent and create record-refusal]
    I --> J[Read the child status and counter result]
```

| What the receiver does | What the caller sees | What the caller should do |
| --- | --- | --- |
| Returns 202 | API 200 and `result.statusCode = 202`. No child is configured for success. | Record acceptance. The receiver may still be processing the ticket. |
| Returns 503 | API 200 with `status = "failed"`, `eval.passed = false`, `result.statusCode = 503` and `followUps` | Keep the failed delivery visible. Check the child run ID and status. A successful counter update does not deliver the ticket. |
| Times out or disconnects | API 502 for the failed notification. No Eval route runs. | Check the receiver's records before sending another request. Delivery might have occurred before the connection failed. |

This distinction depends on the action. The built-in `notify` returns an
HTTP status as its result. A configured API tool normally reports a non-2xx
response as an execution error.

## 5. Investigate a restart or retry

Open **Workflows → Execution history** or choose the history icon beside
`deliver-ticket`. Select the run and match its ID to the response header.
In the [run details](../README.md#execution-history), compare the input and
output of `notify` and read the Eval result. To see retries, run a workflow
with the `demo` action and default inputs. The first two iterations show
feedback and the third passes.

1. Check the parent status, saved event, action outputs, Eval and any
   `failedStage`. Look up children by `workflow_runs.parent_run_id`.
2. If the server stopped after committing the refusal, recovery can claim
   the child row. There is no need to resubmit the parent.
3. If it stopped during `notify`, the uncommitted chain can run again.
   Compare the receiver's `Idempotency-Key` with its receipt. Recovery
   reuses that key for the same step and attempt. A fresh request has a new key.

**One attempt can produce multiple HTTP requests.** In a local test, the
receiver read the POST and closed the connection before replying. It saw a
second POST with the same key, even without a server restart. Store the
operation's outcome against that key so a repeated request does not create
a second ticket.

The example uses a single attempt. A custom Go evaluator can request a retry
and supply feedback. The next attempt still sees the original event, plus
the earlier action and Eval results. Only the terminal outcome starts a
follow-up. An optional `onSuccess` can route an accepted ticket elsewhere.

## 6. Change a shared sequence

The team decides to preserve capitalization. The author reads
`GET /api/sequences/ticket-label`, checks who uses it, then replaces its
second action with `trim` in **PUT `/api/sequences/ticket-label`**.
Keeping the second step retains the projection that excludes the internal note.

```json
{
  "version": 1,
  "actions": ["trim", "trim"],
  "inputMappings": {
    "2": {
      "text": {"step": 1, "field": "text"},
      "ticketId": {"step": 1, "path": "/tickets/0/id"}
    }
  }
}
```

On a clean run the sequence advances to version 2. A 409 means someone
else saved first. Read the new definition and reconcile the changes.
Rerun preview and check for `Printer offline` with the same ticket ID.
New delivery runs use the revised sequence automatically. There is no
separate publish step, so test shared edits in isolation before applying
them to live workflows.

## Alternate journey · Let the model choose the next tool

A support agent asks for a customer's contact address. The integration
developer wants the system to decide whether it has enough data to answer
or needs a lookup. The fixed ticket delivery above remains independent.

1. The operator enables the contacts API and [planner](../README.md#optional-llm-tool-selection),
   then the author selects only `lookup_contact` under **Allowed tools** in the
   workflow editor. The author can check field descriptions with `GET /api/tools?category=contacts`.
2. The equivalent inline request to **POST `/api/events`** includes the same selection.

   ```json
   {
     "trigger":"message",
     "action":"llm",
     "allowedTools":["lookup_contact"],
     "goal":"Look up the customer's email address. Explain if it is unavailable.",
     "data":{"customer":{"id":"c42"}}
   }
   ```

3. A valid choice maps `/customer/id` from source 1 into `customerId`.
   The backend checks that choice, checkpoints it, executes the tool and
   gives the model the result as source 2. The model can also answer without
   calling a tool.
4. The agent checks the answer against the tool result in `steps`. A final
   answer can say that information was unavailable. If lookup evidence is
   missing, the agent leaves the address unconfirmed.

The planner receives the complete event data and tool results. The operator
should only enable tools and model endpoints appropriate for that data.
See the [PRD](prd.md) for limits and acceptance tests.

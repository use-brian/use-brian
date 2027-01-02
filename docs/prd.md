# Product requirements · use-brian-v2

**Scope** — Current API and workflow engine. This document describes the
implemented design. The last section records open product decisions.

[User journey](user-journey.md) · [API guide](../README.md) · [Acceptance scenarios](#acceptance-scenarios)

## Product decision

Teams should be able to define a routine once, reuse it across workflows
and trace what happened to each incoming event. A known procedure runs
in a fixed order. When the next step depends on information discovered
during execution, an author can opt into an LLM that chooses among tools
the operator has allowed.

The design makes three choices explicit.

1. **Reuse steps independently.** A change to a shared sequence should
   reach new runs of every consumer. Each workflow keeps its own trigger,
   evaluation and routes.
2. **Separate evaluation from execution errors.** A completed operation
   can produce an unacceptable result. Authors can route that outcome to
   another workflow. An interrupted operation needs investigation because
   its external effect may be unknown.
3. **Preserve the run that started.** Definition edits and server restarts
   must not rewrite completed iterations or change the steps already
   selected for a persisted run.

## Users and outcomes

| User | Job | Evidence of success |
| --- | --- | --- |
| Workflow author | Compose named actions, map fields and reuse sequences | Two workflows use one sequence while keeping separate routes |
| Integration developer | Submit an event and interpret the outcome | Can identify the parent, final result and any child failures from the response and run record |
| Operator | Control integrations, investigate interruptions and recover work | Can trace a checkpoint to a tool receipt and determine what may run again |

These responsibilities can belong to the same person. The TypeScript
app manages workspaces, themes, plugin installations, Page content and Office files.
Authors can build sequences, map fields, save workflows and run them in
the browser or through the API. Operators inspect committed iterations in **Execution history**.

## What users can build

| Object | What it owns | Lifetime |
| --- | --- | --- |
| Workspace | Themes, plugin installations, workflow and sequence names, counters, runs and content | Stored in PostgreSQL. Existing v2 data belongs to Personal. |
| Page or Office file | Content, title, revision history and archive state | Stored independently of workflow runs and plugin availability. |
| Action or tool | Executable behavior. A tool also supplies categories and input/output descriptions. | Registered by the server in Go |
| Sequence | An ordered list of actions and local field mappings. Referenced as `@name`. | Independently versioned in `action_sequences` |
| Workflow | A named action, a chain or an LLM goal, with optional trigger restriction and outcome routes | Current version in `workflow_definitions` |
| Run | One invocation, its resolved plan, original event, attempt budget, status and history | Persisted in `workflow_runs` when PostgreSQL is enabled |
| Iteration | One pass through Event → Action → Eval, including feedback or a failed stage | Appended to one run's history |

**Choosing the right boundary** — Use a sequence when several workflows
share steps within one iteration. Use a follow-up workflow when the next
operation needs its own run, evaluation and history. Use a custom Go
evaluator when success depends on a business condition beyond the action's
success result.

## Execution and routing

```mermaid
flowchart TD
    R[Receive event] --> Start[Resolve sequences and both routes]
    Start --> V{Plan valid?}
    V -->|No| Reject[Reject before running actions]
    V -->|Yes| E[Original event plus committed history]
    E --> A[Run action, fixed chain or planner turn]
    A --> Q{Eval outcome}
    Q -->|Passed| S[Commit success and optional success child]
    Q -->|False, attempts remain| Retry[Commit result and feedback]
    Retry --> E
    Q -->|False, budget exhausted| F[Commit failure and optional failure child]
    E -.->|Error| Stop[Stop without a child]
    A -.->|Error| Stop
    Q -.->|Error| Stop
    S --> C{Child created?}
    F --> C
    C -->|Yes| Child[Run child with separate history]
    C -->|No| EndRun[Return outcome]
```

The diagram shows persisted execution. The API waits for the selected
follow-ups. A failed checkpoint stops progress before the next iteration.
Without PostgreSQL, callers can run inline actions with in-memory history.
Saved definitions, shared sequences, follow-ups and restart recovery need
PostgreSQL.

## Functional requirements

### Workspaces and built-in plugins

| ID | Required behavior |
| --- | --- |
| W1 | Scope definitions, sequence resolution, counters, runs, follow-ups, recovery and content by workspace. Preserve existing URLs for Personal. |
| W2 | Start new workspaces without plugins. Record each plugin installation in PostgreSQL. After member setup, only workspace administrators can install and uninstall. Uninstalling hides the app, blocks calls and removes actions from discovery and planner selection while preserving content. |
| W3 | Expose installed plugins through MCP and named workflow actions. The workspace comes from the request path. Tool input cannot change it. |
| W4 | Let users create, edit, archive, restore and download pages, documents, spreadsheets and presentations. Check versions before writing and reuse committed built-in writes on interrupted step replay. |
| W5 | Authenticate the caller, resolve current workspace tags once, and filter visible messages, plugin records, files, revisions, workflows and sequences. Default to personal visibility for members. |
| W6 | Keep built-in actions, counters and follow-ups within the run tag. Check current membership during recovery. |
| W7 | Each workspace has separate users, teams, profiles, credentials and administrator setup. An administrator can create users and departments, assign multiple users to a department, edit roles and revoke access. Preserve the last administrator. Let members replace only their own token. |
| W8 | Share up to five custom themes per workspace. Let members generate and refine palettes with AI, choose colors manually, rename and remove themes, and select a personal appearance per workspace in their browser. |
| W9 | Let people chat within one allowed audience at a time. Post ordinary messages without an LLM. Offer visible message-compatible workflows as slash commands, record each command with its run and link to execution details. |
| W10 | Group Projects and Tasks in one installation. Install CRM independently for companies, contacts and deals. Support listing, reading, creating and editing via the app, workflows and MCP. Enforce matching workspace and audience on linked records. |
| W11 | Search and filter the plugin catalog by the combined capability categories of each plugin’s tools, including before installation. |

The [workspace guide](workspaces.md) covers supported content formats
and the [permission guide](permissions.md) describes membership and visibility.

### Author and reuse

| ID | Required behavior |
| --- | --- |
| A1 | Create, list, fetch and replace workflows and sequences through separate HTTP libraries. Saving a definition performs no action. A duplicate create or stale replacement returns 409. |
| A2 | Resolve `@name` only in the sequence library. Allow the same name in both libraries. Support repeated and nested references. A sequence cannot specify a trigger, goal or outcome route. |
| A3 | Give the first action the event data. A later action receives the full previous result by default. Explicit mappings select only named inputs from earlier outputs, including nested objects and array elements via JSON Pointer. Preserve value types. |
| A4 | Treat a sequence as one step in the caller's mappings. Route its input to the first action and expose the last action's result. Preserve local mappings and record each expanded action in history. |
| A5 | Check enabled actions, references, trigger compatibility, cycles, mapping structure and size limits before side effects where determinable. Reject an unavailable runtime field before the receiving action runs. Earlier steps may already have executed. |
| A6 | Offer a built-in message workflow that discovers actions, drafts a workflow from a requirement and validates it. Open the draft for review before saving and keep proposed actions idle. |
| A7 | Allow Agent as a standalone action or a step in workflows and reusable sequences. Use **Agent Instruction** as the system message prefix on every call. Keep event text in the user message. Preserve instructions and tool selections during expansion and show them with the step input and response in history. |
| A8 | Let a single Agent action return named, validated fields, including lists. The editor and AI builder support these outputs in step mappings. |
| A9 | Repeat an action for each list item. Combine current item fields with earlier outputs. Keep item order, per-item keys, results and failures. Empty lists run zero actions. |
| A10 | Route later actions with if/else conditions on output fields. Show branch decisions and skipped actions in history. Shared later actions receive the most recent executed result. |

### Invoke and evaluate

| ID | Required behavior |
| --- | --- |
| E1 | Accept webhook, message and schedule events over HTTP. Generate a UTC timestamp when omitted. Dispatch saved one-time, daily, weekly, monthly and cron schedules automatically in their configured time zones. Apply [event filters](workflow-triggers.md) before starting a run. |
| E2 | Support inline execution and invocation by saved name. Bind fresh event data to the resolved definition. Reject overrides of saved actions, mappings, goal, routes or version. |
| E3 | Fixed chains use one attempt and an automatic success check by default. Stop at the first unsuccessful step. Developers can configure custom evaluators and attempt budgets in Go. |
| E4 | On retry, preserve the original event and metadata. Action and Eval can access any earlier iteration. Eval also receives the current action result. Commit the attempt before the next one starts when using PostgreSQL. |
| E5 | On a pass, select only `onSuccess`. On a final false Eval, select only `onFailure`. Both routes are optional. A stage error or cancellation takes neither. A child receives the final output as data, the trigger, user and timestamp, with independent history and no inherited request signature. |

### Discover and choose tools

| ID | Required behavior |
| --- | --- |
| T1 | Expose enabled API and MCP tools by category. Each can have multiple categories, field descriptions, required inputs and output descriptions. Keep connection settings and tokens server-side. Category lookup never executes a tool. |
| T2 | Fixed workflows make no planner calls. A standalone `llm` workflow requires a configured model, a goal and its own nonempty `allowedTools` list. Only selected API and MCP tools installed or configured for the workspace reach the planner. Callers cannot override a saved selection. The model may select one allowed tool with mapped arguments or give a final answer. |
| T3 | Validate the tool and argument references before execution. In planner mode source 1 is event data and subsequent sources are completed tool outputs. Reject literal arguments, undeclared tools and unknown fields. With persistence, checkpoint each decision before its call and the result before replanning. |
| T4 | For standalone planners, return the model's final text and tool receipts separately. A final answer can explain why the goal was blocked. Its presence ends the planner loop. An integration requiring evidence of delivery must check the receipt. |
| T5 | Each Agent step can use up to five calls to explicitly selected workspace API or MCP tools. An empty selection disables calls. A generated draft cannot grant access. Validate mapped inputs against the step input and previous tool results. Checkpoint each tool decision and successful result. Keep the final text or structured response as a single action output. |

### Persist and recover

| ID | Required behavior |
| --- | --- |
| R1 | Snapshot expanded actions, mappings, selected workflow versions, budgets and both possible routes when starting a persisted run. An edit affects new invocations. Recovery still requires compatible registered handlers and the tools selected in the run snapshot to remain available. |
| R2 | Commit the terminal checkpoint and at most one selected child row atomically. Link the child by `parent_run_id`. A child failure leaves the parent's recorded outcome intact. |
| R3 | On startup, claim unfinished runs under an exclusive advisory lock. Restore typed history and resume the first uncommitted iteration. Skip terminal runs. A disabled handler can leave a run pending for operator review. |
| R4 | A fixed chain is one checkpoint unit. Its uncommitted steps may execute again. Use stable per-run, attempt and step keys for supported outbound writes. The receiving service must deduplicate requests. A new submission creates a new run. |
| R5 | List visible runs by workspace or workflow. Show the version, status, original data, input and output for each executed action, and each iteration’s Eval outcome and feedback. Distinguish stage errors from a false Eval. Enforce the run tag on both list and detail reads. |
| R6 | Allow a user to rerun a visible execution with its original or edited event data and metadata. Keep the workspace, tag and trigger fixed. Apply current permissions and plugin availability. Start a fresh run linked to its source, with independent history. |

## Caller contract

| Situation | Observable result | Caller decision |
| --- | --- | --- |
| Invalid signature, invalid input or missing saved name | 401, 400 or 404 respectively | Correct the request or definition. A runtime mapping error may follow earlier effects. |
| Fixed chain passes | HTTP 200 with final `result` and ordered `steps` | Check any `followUps` separately. |
| Final false Eval has a failure route | HTTP 200 with parent `status = failed`, `eval`, `result` and `followUps` | Treat the parent as failed even when the child succeeded. |
| Final false Eval has no route | Error response. The persisted parent is failed. | Inspect history and receipts before resubmission. |
| Model or upstream tool fails | Typically 502. Exceeding the planner tool budget returns 422. | Investigate the failed stage. No automatic failure route is selected for errors. |
| Storage is unavailable | Library access or run creation can return 503. A checkpoint failure stops execution. | Check the last committed state before starting another run. |

Preserve the `X-Workflow-Run-ID` header when present. A successful response
does not always include a top-level `status`. A child reported as
`unavailable` needs reconciliation against its database row.

## Constraints and exposure

| Area | Current boundary |
| --- | --- |
| Composition | Up to 32 expanded actions, 16 levels of sequence nesting and 16 distinct workflows across both routes including the root |
| Data | 1 MiB request body, 1 MiB mapped input and 1 MiB tool response limits. Mappings target top-level input names. |
| Calls | 5 seconds for `notify`, 15 seconds per API or MCP call, 30 seconds per model request. These are per-call limits. |
| Planning | Up to five tool calls and six model requests. The model sees the goal, full event data and completed tool results. The backend excludes event metadata and configured credentials from the prompt. |
| Access | Optional shared-secret signatures cover event bodies. Library signatures also bind method and path. After provisioning, a bearer token and matching workspace membership are also required. Signed requests are not deduplicated. |
| Storage | Event data, intermediate outputs and history can contain sensitive values. Filtering the final output does not redact prior steps. The verified signature is stored separately while the run is active. |

## Acceptance scenarios

These are observable checks for the current design. The linked tests and
[walkthrough](user-journey.md) provide reproducible examples.

| Scenario | Passing condition | Evidence |
| --- | --- | --- |
| W1–W4 · Isolate content and actions | Same-named workflows run independently. Uninstalled tools cannot run, even through a saved sequence. A mapped chain creates a Page and an Office file. A stale revision fails and a recovered write yields one item. | [Plugin lifecycle](../backend/server/plugins_test.go), [workspace tests](../backend/server/workspaces_test.go) and [Office exports](../backend/plugins/builtin/export_test.go) |
| W5–W6 · Filter by tag | Hinson sees personal, Engineering and workspace messages. Another engineer sees two. A non-engineer sees only the workspace message. A revoked team run stays pending. | [Permission tests](../backend/server/permissions_test.go) |
| W7 · Manage members | Setup works once per workspace. A token opens one workspace, even when another workspace uses the same user ID. Team changes apply within one workspace. Members cannot promote themselves and a workspace retains its last administrator. | [Membership tests](../backend/server/members_test.go) |
| W8 · Customize a workspace | Themes persist on restart, remain isolated by membership and workspace, and enforce the limit during concurrent requests. Invalid model outputs are rejected. | [Theme tests](../backend/server/themes_test.go) and [permission tests](../backend/server/permissions_test.go) |
| W9 · Chat | Notes persist without starting a run. Commands resolve a visible workflow, keep the selected audience and open the recorded execution. | [Chat tests](../backend/server/chat_test.go) and [browser tests](../frontend/quality/browser.mjs) |
| W10–W11 · Discover and use plugins | Filter CRM by Sales. Map a project to a task and a company to a contact. Reject stale edits, inaccessible links and calls after uninstall. | [Plugin tests](../backend/server/plugins_test.go), [permission tests](../backend/server/permissions_test.go) and [browser tests](../frontend/quality/browser.mjs) |
| A1–A2 · Share one sequence | Two workflows use an independently edited sequence. A stale edit returns 409. A same-named workflow remains independent. | [Sequence library tests](../backend/server/sequences_test.go) |
| A3–A5 · Map nested values | Renamed values from earlier steps retain large integers and nulls. Missing paths stop the destination. Nested references preserve local numbering. | [Chain tests](../backend/actions/chain_test.go) and [sequence tests](../backend/workflow/sequence_test.go) |
| E1–E2 · Invoke by name | All three trigger types work. A caller cannot replace the saved plan. A pending run retains its version after an edit. | [Event tests](../backend/server/events_test.go) and [definition tests](../backend/server/definitions_test.go) |
| E3–E5 · Decide when to route | False then true starts one success child. Two false results with a two-attempt budget start one failure child. An Eval error creates no child. | [Branch tests](../backend/server/failure_test.go) |
| A6–A7 · Author with AI | A model proposes only enabled actions. A reviewed draft can be saved, run and inspected. Invalid tool names, mappings and attempts to overwrite the built-in workflow fail. | [Authoring tests](../backend/server/authoring_test.go) and [editor tests](../frontend/quality/browser.mjs) |
| T1–T4 · Choose tools | A fixed chain without AI actions makes zero model calls. A simulated planner can choose API then MCP. Unlisted tools and a sixth tool call are blocked. | [Tool tests](../backend/server/tools_test.go), [planner integration](../backend/server/planner_test.go) and [guard tests](../backend/planner/workflow_test.go) |
| R1–R4 · Recover interrupted work | Recovery preserves committed history and the original target. Repeated startup scans create no duplicate child. Interrupted notification retries retain their key. | [Recovery](../backend/server/postgres_test.go), [handoffs](../backend/server/composition_test.go) and [notifications](../backend/server/actions_test.go) |
| R5 · Inspect a run | A run retains earlier mapped inputs after a sequence edit. Hidden runs are absent from lists and inaccessible by ID. | [History tests](../backend/server/history_test.go) and [tag tests](../backend/server/permissions_test.go) |
| R6 · Rerun from history | Original inputs survive a rerun. Edited inputs change only the new record. A user cannot change the audience, forge a signature or rerun a hidden execution. | [Rerun tests](../backend/server/rerun_test.go) and [tag tests](../backend/server/permissions_test.go) |

## How to measure outcomes

These are proposed measures. No production baseline or target has been
established. Report the observation window and sample size with each.

| Question | Measure | Source or missing evidence |
| --- | --- | --- |
| Are authors actually reusing work? | Sequences referenced by at least two distinct current workflows divided by all saved sequences | Traverse current definitions, including nested references. Count each consumer once. |
| Does a routed failure get handled? | Failed parents with a successful immediate child divided by failed parents with a selected failure child | Join run rows by parent ID. Report pending children separately. This measures completion of the follow-up. |
| Can operators trust delivery? | Logical deliveries with multiple external effects for the same idempotency key divided by logical deliveries observed | Requires receiver-side receipts. Request counts alone cannot establish duplicate effects. |
| Are planned goals met? | Sampled planner runs with independently confirmed outcomes divided by reviewed planner runs | Requires a task-specific rubric or receipt. A generated answer alone is insufficient evidence. |

## Scope limits and open decisions

The current release has no built-in broker consumer, separate reader and editor permissions, approval step, or automatic rollback
of external writes. The planner selects tools during a run. It does not
publish a new reusable workflow.

| Decision to make | Why it matters |
| --- | --- |
| Should a shared sequence edit require a preview of affected workflows or explicit version pinning? | Every consumer currently takes the latest sequence on its next run. |
| Should every response use a common outcome field and expose a run lookup by ID? | Clients currently reconcile HTTP status, parent result and child statuses across different response shapes. |
| Which model-selected writes need human approval, and what constitutes proof of completion? | Permission to call a tool and evidence of a successful business outcome are separate decisions. |
| How long should execution history be retained? | Full inputs and intermediate results can outlive the external action. |

# Chat reply streaming and reload

Eligible native web chat admits accumulated context for the original reply once
at the start of each agent loop, not before each model pass.
Immediate presentation, transcript retention and later history reads are separate
decisions: a visible answer need not have been saved, and a database row alone
does not establish that a later reader may see its source-dependent content.

## Streaming under backpressure

The Codex transport receives notifications independently of the query-loop
consumer. When authorization or delivery is slower than incoming notifications,
combine adjacent queued text deltas of the same kind, up to 4,096 JavaScript
characters per combined delta. Apply this to text and reasoning separately.
Do not add a batching timer, merge across a tool/usage/error boundary, mutate
an already yielded chunk, or alter the final text. Individually larger provider
deltas retain their original size. Tool arguments and lifecycle events keep
their existing order and identity.

Coalescing reduces work when the consumer is behind. It does not shorten the
provider's inference time. The authorization path depends on the response type,
as described below.

## Native web reply authorization

```mermaid
sequenceDiagram
    participant U as User
    participant R as Native chat route
    participant S as Scope resolver
    participant C as Scoped history and context
    participant A as Live input authority
    participant M as Model
    participant T as Tools
    participant P as Retention and later history
    U->>R: Send message
    R->>S: Resolve actor, assistant, session and stored destination
    S-->>R: Scoped access, pinned ceiling and local bindings
    R->>C: Read permitted history and context
    C-->>R: Admitted content and source evidence
    R->>A: Once at loop start check authority, input sources and retained reads
    A-->>R: Admit loop input or refuse before entering loop
    loop Model and tool iterations including retries and recovery
        R->>R: Verify turn is active and output belongs to original chat
        R->>M: Dispatch with no context reauthorization or recipient step
        opt Tool call
            M-->>R: Tool request
            R->>T: Live authority and scoped tool checks
            T-->>R: Checked result and new source evidence
            Note over R,T: New data requires its own scoped read and result checks
        end
        M-->>R: Original reply output
        R-->>U: Release under local bindings with no fresh recipient authorization
    end
    R-->>U: Release final pending frames
    R->>P: Persist admitted original reply and full lineage
    P-->>R: Saved or structural refusal or technical failure
    U->>P: Read history later
    P-->>U: Content only after current viewer and source checks
```

Eligible native web turns use a `TurnDeliveryAdmission` bound to the original
execution, evidence accumulator and stored destination. Scoped context reads
remain restricted. The implementation uses branded `createLoopInputAdmission`
to wrap the existing full **authority, input-source and retained initial-read**
check once at loop start. Thereafter each model handoff uses only the local
context-continuation guard, not a live reauthorization of accumulated context.
This includes retries, provider replacements, compaction, recovery and empty
synthesis continuations, even after revocation during that loop. A new loop or
turn gets fresh admission. This is not a database snapshot atomicity guarantee.

There is **no separate original-recipient or stored-audience authorization** at
model dispatch, output staging or physical release. There is no cached audience
proof to seed or reuse. Native original-reply calls use the local original-reply
check rather than full delivery-audience authorization.
`authorizeBufferedDelivery` checks identity, ownership and cancellation only,
with sticky refusal and disposal enforced. Generic `authorizeDelivery` remains
for other delivery policies.

Newly acquired data remains subject to its own live scoped read and tool-result
checks, not a repeat accumulated-context admission or separate reply-audience
proof. Revocation or reclassification after loop input admission does not trigger
context reauthorization on a later pass in that loop. New reads, tool dispatch
and tool return can still refuse after revocation, so this does not promise that
all operations finish. Original reply release remains locally guarded.

Private replies remain locally bound to the original session and destination.
Shared-room restrictions, including exclusion of user-private context and
shared Project scope limits, remain context-read limits. Optional context source
admission and Page anchor/input-source checks remain too. None creates a separate
reply-audience step. Local execution/destination/ceiling bindings, Stop, disposal
and sticky local refusal still prevent further release. Sink binding remains
enforced at each handoff. This policy does not authorize
forwarding to a new destination. Other profiles, channels and fallbacks retain
their default live checks; see the [action and delivery contract](action-permission-snapshots.md).

Final pending frames are released **before** the original-reply persistence
attempt. Bytes already sent cannot be recalled.

The original admission binds the execution, session, destination and pinned
ceiling to the exact source accumulator. The owner-only transaction introduced
by `8385_admitted_native_reply_retention.sql` saves the full lineage and checks
the turn lease, Stop state, structure and completion. Native membership changes
alone do not block a native-only save.

A `saveMemory` tool call is an independent write, not part of saving the
reply. A native member saving their own private memory after `readChatHistory`
uses the active turn lease and a non-owner transaction. Keep the exact dialogue
records and Memory index observations. Include the current message but stop
the topic window before its pending annotation: publishing the reply must not
change the history the tool actually read. Later reads check both sources again.
A completed stream does not establish that a tool succeeded, and a source
refusal is not permission to replay the turn or its tools.

### Interrupted context reads

Native web chat can silently reacquire history or prompt Memory **once per
turn**, and only after a recognized read interruption. A successful read adds
no refresh query. Statement and lock timeouts, an unavailable lock or pool
checkout, and a packed Memory snapshot conflict share that one allowance.
The original execution must still own the running turn. Check its credential,
permissions and live turn token before and after reacquisition. Use the same
history bounds and acquire fresh source evidence before returning the result.

Never resend the message or rerun a classifier, model call or tool. Cancellation,
revoked access, changed sources, pending or possible tool effects and uncertain
commits are not refreshable. If recovery fails, stop and report the error.
Separate conversations have separate allowances; shared Memory still requires
current access in each conversation.

A connector can allow reading an observation while forbidding storage of a
derivative. For each direct or inherited governed observation, the writer binds
fresh `derive` and `retain` decisions to the same transaction as the reply.
A previous utterance alone does not count as a new use of its upstream sources.
If a required decision is missing or expires, the write rolls back. Stop cannot
mint a new connector decision after cancellation. Governed publication shares
the workflow publication limit so that at least one system connection remains
available for authority reads. It needs a system pool of at least two.

On a failed or empty native turn, save the paired rows and continue recovery
without starting state analysis or recording successful skill invocations.
A saved and delivered synthesis can receive the same access-change notice as
a saved primary answer if optional work later loses authority. It does not
create a second completion record or authorize the follow-up. If a title
or turn-count lookup loses its source after confirmed delivery, stop the
lookup and send the saved-reply notice and `done`. A refused or uncertain
reply save must never receive that notice.

Saving does not grant later read access: history reads still check current viewer
and source authority. A saved reply may therefore be hidden after refresh
following revocation.

## Authenticated transcript reads

### Attachments before the first message

A native personal Chat upload that creates its staging session must use
`createPersonalWebSession`, with the actor, authentication session and auth
version taken from verified request claims. Use the resolved assistant's
workspace and the selected Team/Project context. Never manufacture the personal
session admission receipt through the legacy session upsert or accept auth
claims from multipart fields. Missing authentication claims refuse the upload
before parsing or caching the file. Existing-session uploads retain their
current session-read gate and do not create another session.

The 2026-11-04 attachment failure was a staging-session insert refused by
`personal_session_admission_required`, before PDF parsing began.

### Refusals and authenticated history boundaries

For policies that perform delivery-audience authorization, an output boundary
must preserve a structured `delivery_audience_unverified`
refusal so the chat route can report the existing destination-access error.
It must still invalidate that execution and prevent later output. An input
failure retains the generic model-context refusal, and private diagnostics
such as the refused Team axis never enter the client error payload.

The browser history endpoint must resolve the verified native caller's current
read-only session authority and read the canonical admitted history, including
its immutable source dependencies and topic annotations. It must revalidate
the captured evidence at the actual JSON response boundary, after profile
lookups. Never fall back to an owner-pool history read or use source IDs supplied
by the browser as authority. Keep the existing session and anchor access gates.

A null native query floor means admission was lost: normalize it to a scope
refusal, rather than throwing a JSON schema error that poisons the session list.
The chat surface uses strict SDK history reads: transient failures reject and
must not masquerade as a successful empty transcript and erase visible messages.
Authoritative 401/403/404 responses evict the transcript cache and painted rows;
previously readable content must not remain visible after access is withdrawn.

Session lookups inside source and recipient authorization are read-only. They
must not refresh session recency while another authorization transaction holds
that session's row lock. Ordinary UI recency updates skip a currently locked
row; this never changes turn heartbeat or publication guarantees. See
the contention contract below.

## Database contention

The 2026-10-29 home-server incident included a deadlock between a workspace
picker update and session-history admission. Increasing the API pools to 16
removed checkout timeouts after the 23:33 HKT restart, but 49 SQL statement
timeouts remained. Pool capacity and conflicting row locks are separate limits.

Migration `8142_workspace_navigation_policy_revision.sql` excludes picker-only
membership updates from the older workspace access-policy revision trigger.
Compare every old/new column except `picker_pinned_at`, `picker_hidden_at` and
`picker_last_opened_at`, so present and future authority fields stay protected.
Inserts, deletes and all other membership changes retain their workspace lock,
revision and notification protocol. The application-policy epoch trigger
already excludes personal navigation changes.

Recency is best effort: select the session row with `FOR NO KEY UPDATE SKIP
LOCKED` before updating `last_active_at`. A busy row must remain readable.
Authorization uses `readSessionById`, which performs no recency write. This
never skips turn ownership, heartbeat, cancellation, publication or scope writes.

Historical-label projection identifies immutable non-history selectors in one
metadata read. Do not recursively admit every ordinary field merely to
determine that its selector is not Memory history. Skip these probes only for
positively identified ordinary selectors. Unknown resources, including metadata
not yet committed by the current transaction, retain the original RPC on that
transaction. Every history root still receives its current SQL proof on the
exact supplied tuple; all ordinary fields keep their full existing validation.
Repeat classification and authorization at the final footprint check. Metadata
discovery grants no permission, and no authorization result is cached between calls.

## Regression coverage

- Burst notifications coalesce under a paused consumer with unchanged text,
  bounded combined chunks, and preserved reasoning/tool/completion order.
- Each eligible native loop checks full authority, input sources and retained
  reads once at entry. Later passes use only local continuation guards, including
  retries, provider replacements, compaction, recovery and empty synthesis after
  revocation. A new loop gets fresh admission. No separate recipient check runs
  at dispatch, output staging, release or saving.
- Shared-room context reads, optional context source admission and Page
  anchor/input-source checks remain scoped at their read/admission boundaries.
  New tool reads and dispatch/return checks stay live without reauthorizing all
  accumulated context or adding a reply-audience proof.
- Binding, ceiling, cancellation and sticky refusal are enforced. Final pending
  frames precede admitted-reply persistence with full lineage and no renewed
  native membership check. Structural refusal or technical
  storage failure does not retract the visible answer.
- Reload returns a saved assistant reply with protected native dependencies to
  its authorized reader, and refuses a withdrawn or unrelated reader.
- Later-history read admission is checked again after asynchronous response
  preparation, independently of loop input admission.
- Missing query floors fail closed without exposing content or crashing title
  projections, and failed browser history fetches reject.

## Telegram legacy null `sessions.workspace_id`

Native channel turns admit history through `session_context_parent_snapshot` /
`application_session_query_parent`, which select
`FROM sessions WHERE workspace_id = <assistant workspace> AND id = <session>`.
A personal Telegram DM created before workspace denormalization can still have
`sessions.workspace_id IS NULL` while its assistant is workspace-bound. Inbound
user messages may persist (turn scope supplies `workspace_id`), then
`readAttendedSessionHistory` fails with `DerivedScopeError: scope_source_changed`
and Telegram returns the generic retry notice.

Code fix: personal `findOrCreateSession` ON CONFLICT resume fills a NULL
`workspace_id` from the proposed assistant workspace, and the channel/chat
native transcript gates refuse a projected null session workspace.

### Prod unblock before deploy (home-server Brian)

One-row patch for the known broken DM (`29b60ae5-…`, assistant `736d322d-…`,
workspace `2c9d5a3c-…`). Run against the Brian DB as an operator with write
access; do not broaden to a mass update without review:

```sql
UPDATE sessions s
SET workspace_id = a.workspace_id
FROM assistants a
WHERE s.id = '29b60ae5-cb39-41b8-a4a1-eeab4268f502'
  AND a.id = s.assistant_id
  AND s.workspace_id IS NULL
  AND a.workspace_id = '2c9d5a3c-cea4-4439-baee-24934c1fb2ac'
RETURNING s.id, s.workspace_id;
```

Legacy unscoped message rows (null `session_messages.workspace_id`) stay
unscoped and drop out of native history scans; already-scoped turns remain.
Web session-recovery intentionally leaves null-workspace personal web rows
untouched and mints a new chat — Telegram personal identity is unique, so
resume must backfill rather than mint a second DM row.

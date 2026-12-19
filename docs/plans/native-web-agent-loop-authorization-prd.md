# PRD: Native Web Agent-Loop Authorization and Reply Persistence

- **Scope:** Eligible native web chat original replies only.
- **Implementation:** [PR #536](https://github.com/use-brian/use-brian/pull/536).
- **Related policy:** [Chat turn permissions](../architecture/engine/chat-turn-permissions.md).

## 1. Summary

Authorize the context available to an eligible native web agent loop once, at
loop entry. Allow that loop to continue generating, delivering and saving its
original reply without renewing permission checks over already-admitted context.

Keep independent authorization for new scoped reads, tool actions and tool
results. Keep current authorization when someone later loads saved history.
Continue enforcing local execution identity, original destination, cancellation,
turn ownership and database integrity throughout.

This is a narrowly scoped continuation policy, not a replacement for the product's
entire permission model. In particular, permission to use context in one admitted
loop is not permission to perform arbitrary actions or expose it in another chat.

## 2. Problem

A single answer can involve multiple model passes, tool calls, retries, provider
changes and recovery. Rechecking the same accumulated context at each continuation,
output boundary or save boundary can interrupt an answer that was already admitted.
A save-time permission refusal can also leave an answer visible in the live chat
but absent from stored history.

Users and implementers need explicit answers to four different questions:

1. May this agent loop start with this context?
2. May it acquire new data or perform a requested action?
3. Does this output still belong to its original turn and destination?
4. May the current viewer read the saved conversation now?

These questions must not be collapsed into repeated authorization of the original
context. Saving the admitted original reply must not introduce another permission
veto, while still preserving provenance and structural correctness.

## 3. Product decision

**An admitted native web loop may use, deliver and retain its already-admitted
context even if the relevant access is revoked during that loop.**

This behavior is intentional, including disclosure of that context to the original
destination after revocation. Revocation still affects new reads, new actions,
subsequent loops and later history reads at their independent permission boundaries.

There is no separate original-recipient or stored-audience authorization step at
model dispatch, reply staging, physical release or original-reply persistence.
There is no save-time recheck of the original native admission. An independently
governed connector authorizes storing a derivative separately from reading it.
The original turn cannot grant that right on the connector's behalf.

## 4. Goals and non-goals

### Goals

- Establish one full accumulated-context admission at the start of each eligible loop.
- Avoid renewed permission checks on that context during model continuation,
  original-reply output and original-reply saving.
- Preserve independent live authorization for new operations and new data.
- Preserve source provenance so future history access can be decided correctly.
- Prevent cancelled, invalidated, superseded or misrouted work from continuing
  outside its permitted local lifecycle.
- Make the difference between delivery, persistence and later read access clear.

### Non-goals

- Removing initial authentication, session access or scoped context-read checks.
- Granting unrestricted tools, reads, writes or forwarding rights.
- Reusing one loop's admission for a new loop, turn, execution or destination.
- Enlarging a running execution's pinned scope ceiling after a new grant.
- Removing authorization from later history reads.
- Changing the default live authorization policies of other channels, credentials
  or fallback profiles.
- Guaranteeing that all operations finish or that storage cannot fail.
- Providing an atomic database permission snapshot across the entire loop.
- Using an LLM to classify whether historical message text is safe to reveal.

## 5. Terminology

| Term | Meaning |
| --- | --- |
| Agent loop | One admitted execution that may contain multiple model passes and tool iterations. Retries, provider replacement, compaction, recovery and empty-answer synthesis can remain continuations of that same loop. |
| Initial context admission | The full authority, input-source and retained initial-read checks performed before entering the eligible loop. Preparatory scoped reads still have their own read checks. |
| Admitted context | Context accepted at entry, plus new data subsequently accepted through its independent scoped read and result boundaries. Adding data does not require reauthorizing all accumulated context. |
| Local bindings | The original execution, actor, session, destination, scope ceiling, source accumulator, output sink and turn-token relationships. Checking these identities is not a current permission query. |
| Original reply | The answer produced for the original turn and destination, including its same-loop recovery or synthesis continuation. |
| Reply persistence | Committing the reply, associated provenance and applicable completion records to conversation storage. “Publication” here does not mean making the reply public. |
| Later history read | A new request to load stored conversation content, including after refresh. It uses current viewer and source authorization. |

## 6. User stories

1. **As a chatting user**, I want an admitted answer to continue without repeated
   permission vetoes over context the agent already received.
2. **As a user whose access changes mid-answer**, I want the already-admitted
   original reply to be saved rather than rejected solely because of that change.
3. **As a workspace administrator**, I want access withdrawal to apply to new
   operations and future history reads, even when an earlier admitted reply was saved.
4. **As a user pressing Stop**, I want further generation and delivery to stop
   without allowing a retry to resume the cancelled execution. Text already
   delivered may still be retained under the original stopped turn.
5. **As a developer or reviewer**, I want deterministic, auditable authorization
   boundaries that a model prompt cannot override.

## 7. Required behavior

### FR-1: Initial admission

- Resolve the verified actor, assistant, session and stored destination.
- Acquire history and context through their existing scoped read boundaries.
- Before entering an eligible agent loop, check the complete accumulated input
  authority, source evidence and retained initial reads once.
- If admission fails, do not enter the loop or dispatch its main model request.
- A new loop or turn must obtain fresh initial admission.

“Once” refers to the loop's accumulated-context admission, not to the total number
of authentication or scoped read operations during request preparation.

### FR-2: Same-loop continuation

- Reuse successful admission for subsequent model passes in that loop.
- Include retries, audited provider dispatch, provider replacement, compaction,
  recovery, tool-selection synthesis and empty-answer synthesis where they are
  owned continuations of that loop.
- Do not query current context permissions merely because another model pass or
  original-reply output boundary is reached.
- Do not introduce a separate original-recipient or stored-audience proof.

### FR-3: New reads and tool operations

- Independently authorize new scoped reads, tool dispatch and tool return using
  their existing live permission checks.
- An admitted loop must not treat its initial decision as a general action grant.
- Add successfully admitted source evidence to the tracked accumulator.
- Do not return an unauthorized tool result merely because its invocation began
  while access was available. A mutation may already have executed before a
  return-time refusal, so existing uncertain-effect handling remains necessary.
- Preserve existing handling of operation-specific denials and fatal boundary
  failures. Neither permits the refused operation to proceed.

### FR-4: Local lifecycle and routing

- Check that continuation and output still belong to the original execution and
  destination, within the pinned scope ceiling and bound output sink.
- Stop, explicit disposal, lost ownership and invalid bindings must prevent
  inappropriate continuation or further release.
- Local binding refusals remain sticky. Restoring an identity after a refusal
  must not revive the failed execution.
- Distinguish a Stop-induced delivery refusal from a genuine concurrent refusal.
  Stop must not erase another failure that settles while cancellation is pending.
- A prompt cannot change these server-enforced bindings or mint authorization.

### FR-5: Original-reply delivery and persistence

- Release final pending original-reply frames before attempting persistence.
- Save an already-admitted original reply without renewed accumulated-context,
  recipient or native membership checks. Preserve independent connector
  requirements for direct and inherited data, including paired derive and
  retain receipts for the actual write. Check the full reply and annotation
  together. Refuse the batch if an external source withholds either right.
- Independent follow-up work keeps its own live checks. A refusal of optional
  work must not prevent closing the original reply.
- Bind persistence to the original execution, session, destination, pinned
  ceiling, tracked source accumulator and original turn token.
- Preserve complete provenance, conservative scope requirements, payload/frame
  integrity, applicable annotation atomicity, completion records and lease fencing.
- Permit retention of already-delivered interrupted text under valid stopped-turn
  semantics. Do not let a stopped or superseded turn resume output or append a
  stale reply into a successor's transcript.
- Structural refusal or technical storage failure may still leave a visible but
  unsaved reply. Do not report a confirmed save before commit.
- An uncertain commit must not cause blind replay or duplicate publication.

### FR-6: Later history authorization

- Treat refresh or history loading as a new read operation.
- Check current login/session validity, conversation access and the relevant
  stored source dependencies before returning protected content.
- Use deterministic application and database rules, not LLM interpretation of
  the message text.
- A successfully saved reply may still become unavailable to a viewer after
  access withdrawal. Saving is not a permanent read grant.
- Preserve existing refusal/withholding behavior rather than inventing an
  unrestricted owner-pool fallback for inaccessible history.

### FR-7: Eligibility and isolation

- Apply this policy only to eligible native web original replies selected by the
  trusted host. Other policies keep their existing live authorization behavior.
- Preserve workspace isolation, shared-room context-read limits, Project scope,
  optional-context admission and Page anchor/input-source checks.
- Do not accept a request-controlled boolean, serialized object, model output or
  caller-set database setting as proof of successful initial admission.

## 8. Sequence diagram

The following is the exact sequence diagram from the agreed conversation, unchanged.

```mermaid
sequenceDiagram
    actor U as User
    participant C as Native web chat
    participant A as Authorization
    participant M as Model
    participant T as Tools and scoped reads
    participant D as Conversation database

    U->>C: Send message
    C->>A: Resolve session and read permitted history and context
    A-->>C: Context with source IDs, versions and scope evidence
    C->>A: Authorize accumulated context once at agent-loop start

    alt Initial admission refused
        A-->>C: Refuse
        C-->>U: Context access error
    else Initial admission granted
        A-->>C: Admit this loop
        C->>C: Bind original turn, destination and retention capability

        Note over C,M: Later revocation does not reauthorize admitted context

        loop Model passes including retries, compaction and recovery
            C->>C: Verify turn is active and still bound to original chat
            C->>M: Send admitted context without renewed permission checks

            opt New tool action or scoped read
                M-->>C: Request operation
                C->>T: Check current action and read permissions
                T-->>C: Independently checked result or refusal
                C->>C: Add successfully admitted source evidence
            end

            M-->>C: Original reply output
            C->>C: Verify output belongs to this turn and original chat
            C-->>U: Stream reply without a separate recipient check
        end

        C-->>U: Release final pending frames
        C->>D: Save reply and linked source provenance
        D->>D: Validate original destination, turn token and structural integrity
        Note over C,D: Keep native admission and bind any required connector receipts
        D-->>C: Saved or structural refusal or technical failure
        Note over C,D: Stop prevents further output but may retain already-delivered text
    end

    U->>C: Refresh or load conversation history
    C->>A: Check current login, conversation access and source dependencies
    Note over A,D: Deterministic application and database rules with no LLM check

    alt History access allowed
        A-->>C: Authorized saved history
        C-->>U: Display messages
    else History access refused
        A-->>C: Deny access or withhold protected content
        C-->>U: Saved reply may no longer be visible
    end

    Note over C,A: Every new agent loop requires fresh initial admission
```

## 9. Persisted provenance and history behavior

The saved transcript contains the authored message/reply content and associated
scope metadata. Linked provenance records and turn frames retain source IDs,
versions, scope requirements and derivation relationships, including dependencies
on earlier messages.

The original source's entire text is not automatically duplicated into every
message. The reply may naturally quote or summarize source content, while its
linked evidence records why the content is protected.

Authorization follows recorded dependencies, not inferred sentence-level
attribution. If a reply depends on a Finance document, later reads must account
for the tracked dependency. The system must not ask an LLM whether the reply
“looks sensitive” or whether a particular sentence used that document.

### Example: access withdrawn during generation

1. The user can access the conversation and a Finance document.
2. The loop is admitted with that context.
3. The user's relevant access is withdrawn.
4. The same loop may continue producing and delivering its original answer.
5. The answer is saved without another permission check, assuming its local and
   structural persistence checks succeed.
6. A new tool read can still be denied after withdrawal.
7. Refresh performs a new history-read check and may deny or withhold the saved
   answer. The stored record has not necessarily been deleted.

## 10. Acceptance criteria

| Scenario | Required result |
| --- | --- |
| Initial context admission fails | No entry into the eligible loop and no main model dispatch. |
| Access is revoked after admission, with no new operation | Same-loop continuation, original output and saving do not perform renewed permission checks. |
| Retry, provider replacement, compaction or same-loop synthesis occurs | Reuse initial admission while retaining local continuation fences. |
| A new loop begins | Perform fresh full accumulated-context admission. |
| A tool or new scoped read is attempted after revocation | Its independent live authorization can refuse it. |
| A new result is admitted | Preserve its evidence without reauthorizing all earlier context. |
| Prompt requests another destination or bypass | Local bindings remain unchanged and no capability is minted by the prompt. |
| Execution, accumulator, ceiling, destination or turn token is substituted | Refuse the invalid continuation or persistence attempt. |
| Stop occurs after text was delivered | Stop further output and permit only valid retention of previously delivered text. |
| A genuine refusal settles after Stop | Preserve that refusal rather than treating it as cancellation alone. |
| An execution is explicitly disposed or superseded | Do not revive it or append stale output under a successor's ownership. |
| An app caller forges a retention flag or database carrier | Do not enable the admitted-reply persistence path. |
| Persistence fails structurally or technically | Do not claim a confirmed save or retract bytes already delivered. |
| Commit acknowledgement is uncertain | Preserve uncertainty and do not blindly repeat the write. |
| An authorized viewer reloads saved history | Return permitted content through the existing history-read policy. |
| A viewer lacks current conversation or source access | Deny or withhold protected content according to that read policy. |
| History authorization runs | Use application/database checks with no LLM call. |
| A non-eligible channel/profile executes | Preserve its existing authorization policy. |

## 11. Implementation and rollout constraints

The implementation uses branded loop admission and a non-serializable,
turn-token-bound host retention capability. Migration
`8385_admitted_native_reply_retention.sql` introduces the narrowly scoped,
owner-only transaction-local persistence frame. Its carrier must be authenticated
by database ownership, privileges and original-turn bindings, not merely by its
name or JSON contents.

- Deploy the authenticated forward migration before relying on the new host path.
- Preserve generic publication behavior when the trusted frame is absent.
- Keep catalog authentication, reviewed restore metadata and migration generation
  checks aligned with the shipped release.
- Keep historical migrations immutable and avoid permissive fallback writers.
- Validate native private chats, shared chats and Page threads, as well as
  generic/non-eligible publication paths.

## 12. Verification and observability

Required verification includes unit and real database coverage for admission
reuse, revocation, provenance, capability forgery, cross-turn binding, Stop races,
annotation atomicity, structural rollback, uncertain commits and later history
refusal. Fresh installation and historical migration replay must converge under
the installation authenticator.

Operational reporting should distinguish:

- Initial admission refusal.
- Independent new-operation permission refusal.
- Local lifecycle or binding refusal.
- Persistence structural failure, technical failure or uncertain commit.
- Confirmed save followed by separately refused follow-up work.
- Later history-read refusal.

Do not label all of these as the same permission failure, claim that a saved reply
was unsaved because a later operation failed, or log protected content solely to
explain an authorization decision.

Success is demonstrated by no renewed accumulated-context or original-reply
native retention permission queries on the eligible continuation path, unchanged
independent tool/read and history protections, and successful persistence with
provenance after mid-loop revocation. No numeric latency improvement is claimed
without measurement.

## 13. References

- [Native web reply delivery and history](../chat-reply-delivery.md)
- [Action and delivery authorization contract](../action-permission-snapshots.md)
- [Chat turn permission architecture](../architecture/engine/chat-turn-permissions.md)
- [Reply authorization policy handoff](../architecture/engine/reply-authorization-policy-handoff.md)
- [Loop input admission implementation](../../packages/agent-runtime/src/engine/loop-input-admission.ts)
- [Original-reply retention capability](../../packages/api/src/turn/native-reply-retention.ts)
- [Native publication transaction](../../packages/api/src/db/session-context-revisions.ts)

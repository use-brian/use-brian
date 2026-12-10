# Product handoff: when reply authorization takes effect

## Selected native web policy

The selected code and diagram contract removes the separate original-recipient /
stored-audience authorization step before generation. For each eligible native
original-reply agent loop, accumulated context is admitted **once at loop start**.
The implementation uses branded `createLoopInputAdmission` to wrap the
existing full initial authority, input-source and retained initial-read check.
Subsequent model handoffs use only a local context-continuation guard, with no
context reauthorization after revocation in the same loop. This includes retries,
provider replacements, compaction, recovery and empty synthesis continuations.
A new loop or turn gets fresh admission. Newly acquired data still requires its
own scoped read checks, and tool dispatch/return stay independently live.

There is no separate reply-audience authorization at model dispatch, output
staging or physical release, and no cached audience proof. Native original-reply
calls use a local original check rather than full delivery-audience authorization.
`authorizeBufferedDelivery` checks only identity, ownership and cancellation,
with sticky refusal and disposal enforced. Generic `authorizeDelivery` remains
for other policies. This is not a database snapshot atomicity guarantee.

## Decision path in the current implementation

The workspace flag (`department_read_v2`) selects the **read predicate**, not the **reply policy**. The route selects the latter by whether it can bind a `TurnDeliveryAdmission` to the original native web execution and session. **Live** below means permissions or sources are verified for that operation; **local** means the server checks that it is still writing to the same open, bound reply, without asking the database to re-authorize the recipient.

```mermaid
flowchart TD
    A[Message arrives] --> B[Bind actor, assistant, workspace, session and destination]
    B --> C{Can the route bind native original-reply admission?}
    C -->|No| F[Use existing fallback or channel delivery policy]
    C -->|Yes| D[Pin access ceiling and collect scoped history, memory and file evidence]
    D --> I{ONCE before loop: live authority, sources and retained reads valid?}
    I -->|No| X[Do not enter agent loop]
    I -->|Yes| K{Verify turn is active and output belongs to original chat}
    K -->|Stopped, disposed or binding failed| Y[Stop failed execution]
    K -->|Yes| M[Dispatch to model]
    M -->|Retry, replacement, compaction, recovery or empty synthesis| K
    M -->|Tool requested| T[Check capability and argument scope, then obtain approval if required]
    T -->|Refused or pending| N[No invocation now]
    T -->|Allowed and execution slot ready| G{LIVE refresh: current authority covers pinned ceiling?}
    G -->|No| J[Refuse before invocation and stop failed execution]
    G -->|Yes| H[Execute scoped tool]
    H --> R{LIVE return check: authority still valid?}
    R -->|No| U[Withhold result: a write may already have happened]
    R -->|Yes| E[Check result scope and add admitted source evidence]
    E -->|Next model pass without accumulated-context reauthorization| K
    M -->|Original reply frames| L{Verify turn is active and output belongs to original chat}
    L -->|Stopped, disposed or refused| Y
    L -->|Yes| V[Release to original connection, including final pending text]
    V --> P{Canonical structure, turn lease, Stop and completion valid?}
    P -->|No or technical storage failure| Z[Answer can be visible but unsaved, with an error]
    P -->|Yes| S[Persist full lineage without renewed permission checks]
    S --> Q[Later history read: check current viewer and source authority]
```

### Revocation between two model passes

This example isolates the timing change. Assume a private native session, a Finance source legitimately admitted once at loop start, and no Stop, disposal or local binding failure. The lower branches are **alternative next operations**, not steps every turn takes.

```mermaid
sequenceDiagram
    participant W as Web turn
    participant A as Live authority and source checks
    participant M as Model
    participant U as Original browser connection
    W->>A: Once before agent loop admit authority, Finance source and retained reads
    A-->>W: Input admitted for this loop
    W->>M: Dispatch pass 1
    Note over W,M: Finance access is withdrawn while the model is generating
    alt Model emits reply text from pass 1
        M-->>W: Text for the original reply
        W->>W: Verify local binding and cancellation
        W-->>U: Can release text without a new recipient proof
        W->>W: Persist admitted reply and full lineage without renewed permissions
        Note over W,U: Revocation alone does not prevent saving but storage can fail
    else Model requests a tool
        M-->>W: Tool call
        W->>A: After any approval or queue wait, verify live lease
        A-->>W: Refuse if the pinned grant is no longer covered
    else Another model pass is needed
        W->>W: Local context-continuation guard only
        W->>M: Dispatch pass 2 without context reauthorization
        Note over W,M: Same for retries, provider replacements, compaction, recovery and empty synthesis
    end
    Note over W,A: New loop or turn requires fresh full input admission
```

New scoped reads and tool return checks can also refuse after revocation. The
continuation policy does not guarantee that all operations finish. Saving has no
renewed accumulated-context or recipient permission checks. Later history reads
independently check the current viewer and sources, so a saved
reply may be hidden after refresh following revocation.

Successful host-branded admission binds the original execution, session,
destination and pinned ceiling to the exact source accumulator. Saving the
original reply uses an owner-only, transaction-local SQL frame introduced by
`8385_admitted_native_reply_retention.sql`. It persists full source lineage under
canonical structural, lease, Stop and completion checks, without current
membership or source-retention authorization. These lease checks protect turn
ownership and lifecycle, not renewed permission to use accumulated context.
No renewed accumulated-context or recipient permission check runs during model
passes, output or saving this admitted original reply. Storage can still fail
technically, so admission does not guarantee saving.

Implementation plan: branded [`createLoopInputAdmission`](../../../packages/agent-runtime/src/engine/loop-input-admission.ts) wraps the full initial check once, then enforces local continuation. Existing boundaries: [native eligibility and local versus full admission](../../../packages/api/src/context-scope/admission.ts#L53), [model input in the turn kernel](../../../packages/api/src/turn/kernel.ts#L1362), [native SSE policy selection](../../../packages/api/src/routes/chat.ts#L8096), [release before transcript publication](../../../packages/api/src/routes/chat.ts#L4999), and [live lease before and after a tool](../../../packages/api/src/context-scope/authority-lease.ts#L49).

## Expected outcomes

| Case | Contract |
| --- | --- |
| Access revoked or source reclassified while generating from admitted input | Remaining original output, including buffered frames, can be released without fresh recipient authorization. Subsequent model passes in the same loop use only local continuation guards, without context reauthorization after revocation. A new loop or turn gets fresh admission. |
| A tool supplies a new source | Its own live scoped read and result checks apply, not repeated accumulated-context admission or a separate reply-audience proof. Tool dispatch and return authority remain live and can refuse after revocation. Not all operations are guaranteed to finish. |
| Private chat | Local bindings keep the reply in the original session and destination. This does not authorize forwarding elsewhere. |
| Shared room or Page thread | Shared-room read restrictions, including exclusion of user-private context and shared Project limits, remain. Optional context source admission and Page anchor/input-source checks remain context-read limits, not a new reply-audience step. |
| Recipient or destination changes | Local execution/destination/ceiling and sink bindings remain enforced at each handoff. A new destination is outside this original-reply policy. |
| Retention/publication fails after generation | Release final pending frames first, then persist under the admitted original-reply frame without current membership or source-retention authorization. Canonical structural/lifecycle checks or technical storage failure can leave a visible answer unsaved with an error. Revocation alone does not prevent saving. Released bytes cannot be retracted. |
| Saved reply read later | Current viewer and source checks still apply. Neither original presentation nor successful retention authorizes a later history read. |
| Stop, disposal or local binding failure | Prevent further release. Sticky refusal remains enforced. |

Organization isolation, department restrictions on reads and tool permissions
remain. Other profiles, channels and fallbacks retain their default live checks.
Admitted original-reply persistence is not a renewed live permission decision.
Later history authorization remains live and separate from physical release of
final frames.

See [the turn architecture](chat-turn-permissions.md) and
[the delivery diagram](../../chat-reply-delivery.md#native-web-reply-authorization)
for the loop-admission, local continuation, presentation and retention boundaries.

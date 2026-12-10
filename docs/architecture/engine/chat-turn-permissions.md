# When native web chat checks permissions

Source map below describes the native web admission policy. This describes an authenticated user's native web chat in a workspace, not every channel or system job. **The server gathers context as the user acting through the assistant. The model neither chooses the security scope nor decides which rows it may see.**

Three pieces of turn state answer different questions:

| State | What it records | How it changes |
| --- | --- | --- |
| `executionContext.security.ceiling` | Who is acting, and the maximum labels, operations and assistant visibility allowed at the start | Pinned. A later grant cannot enlarge it. The accompanying authority lease verifies whether it is still valid. |
| `scopeAccumulator.evidence` | What the turn actually used: maximum sensitivity, union of compartments/Projects, and source identities/versions when available | Grows as history, automatic context and successful tool reads contribute evidence. A later General read cannot erase an earlier Finance dependency. |
| Original destination | Who would see the result: e.g. this private session, a stored room audience, or the audience of an anchored Page | Bound independently of the speaker. Local identity and ownership remain bound here. Read limits and later history authorization are distinct from admitted original-reply output and persistence, which have no renewed audience proof. |

## 1. From a message to the first model input

```mermaid
flowchart TD
    A[User sends message] --> B[Resolve user, assistant, workspace and session]
    B --> C{Workspace and Team / Project binding valid?}
    C -->|No| X[Refuse scoped turn]
    C -->|Yes| D{Department read v2 enabled?}
    D -->|No| E[Resolve clearance and allowed compartments from member and assistant scope]
    D -->|Yes| F[Resolve General tier, live department edges and Project admissions]
    E --> G[Apply session and destination limits and pin starting access ceiling]
    F --> G
    G --> H[Read permitted history and automatic context under the scoped viewer]
    H --> I[Build prompt from admitted data and record source evidence]
    I --> J[Admit accumulated context once before entering eligible agent loop]
```

- **Workspace is the organization boundary.** A Team/Project picker supplies a requested binding, not membership. A new binding must resolve in the assistant's workspace. An existing conversation uses its stored binding; requesting a different one is refused, not treated as a scope switch.
- **Within the workspace, v2 evaluates the row.** A General row must fit the lower of the user's and assistant's base clearances. For a department row, *every* department label must admit the row's tier at the lower of the user's and assistant's unexpired department clearances. A credential cap/binding can narrow further. The reference predicate has a row-specific page-grant exception on the human side, not blanket department membership. Private ownership and required Project admissions are separate checks. When bound to a Team, a non-General department row must also include that Team. With no Team selected, the department checks still apply.
- **Relevance and audience can narrow reads further.** Automatic Project context retains only the bound shared Project among admitted Projects. Shared rooms exclude user-private rows; a shared Project room also drops department admissions, keeps only its own Project, and caps General at the room's floor. For example, a user and assistant able to read a Finance memo in private chat cannot use that entitlement to inject it into a shared Project room.
- **Gathering is scoped, not a workspace dump followed by a prompt instruction.** Chat loads authorized history and uses a scoped viewer for assistant identity, ranked memory, workspace identity/memories, voice rules and the file index. It tracks the labels and sources of admitted material so later checks know what the reply depends on. The Team/Project text in the prompt describes the binding; it does not enforce it.

### How the reads actually reach the prompt

```mermaid
sequenceDiagram
    participant R as Chat route and turn owner
    participant S as Scope resolver
    participant DB as Scoped stores and Postgres
    participant E as Turn evidence accumulator
    participant M as Model provider
    R->>S: User, executing assistant, stored session, credential, destination
    S->>DB: Resolve member, assistant, Team / Project, policy and audience facts
    S-->>R: Bound access, write defaults and live authority lease
    R->>DB: Prepare admitted history from compaction boundary
    DB-->>R: Paired messages and evidence (Page thread uses current message here)
    R->>E: Note admitted history or message evidence
    R->>DB: Read ranked indexes and auxiliary context as scoped viewer
    alt Shared audience, optional candidate
        R->>R: Collect candidate sources separately and check lease and audience
        alt Candidate contributes and is provably visible
            R->>E: Merge admitted candidate evidence and use text
        else No contribution, no proof or audience refuses
            R->>R: Omit optional block and its evidence unless the lease failed
        end
    else Private conversation
        R->>E: Note admitted evidence from scoped reads
    end
    R->>R: Assemble messages and once admit loop authority, sources and retained reads
    R->>M: Dispatch admitted request only
```

1. **Resolve the binding before content.** The route checks a new scoped session before creation. On resume the session's stored `contextGroupId` and `contextProjectId` win, including stored nulls. The first message takes the context lock; the lease allows that initial null-to-set transition but not a replacement Team, Project or later lock timestamp. A session *turn slot* controls which run owns the conversation; it is not the *authority lease* that grants access to data.
2. **Compute distinct read and mutation limits.** In the legacy path `resolveOperationCeilingsSystem` reads membership, read compartments (which can include temporary grants) and mutation compartments. Assistant assignment, bound Team/read bundle and Project selection can narrow them. `null` on a scope axis means unrestricted **on that axis**; `[]` means no labelled compartments/Projects on it. In v2 the legacy envelope still exists for compatibility, but the department row predicate uses the department grant. Owner/admin base clearance is confidential; that does not create an unexpired department edge. Shared Projects use a separate roster; owner oversight is read-only and does not replace an acting assistant's roster entry.
3. **Filter in the store, not in the generated answer.** For v2-backed rows `buildAccessPredicate` selects `buildDepartmentReadPredicate`: strict workspace equality plus SQL `department_row_allows` on tier, compartment labels and private owner. It intersects the supplied grant with the ambient grant when both exist. For shared audiences the store substitutes a non-user viewer so the private-owner match cannot succeed. RLS-backed tool transactions additionally install the scoped identity, assistant and applicable v2 context, binding and cap as transaction settings. Readers for other resource types may also have their own source/visibility predicates; this is not one universal SQL query.
4. **Rank and bound what survives.** `viewerCtx` includes the bound Project and activity inferred from the message for relevance, not authority. The route reads identity/soul, ranked memory, workspace and voice context; ambient indexes may be deferred. The memory index cap is **60**, the workspace file index cap **50**. The latter requires a workspace, a wired store and the `files` capability. This is an index, not 50 complete file bodies. Subsequent explicit retrieval is a new tool action, not an exemption from scope. Initial compacted history remains subject to scoped reads and loop-start input admission. Compaction continuations within the admitted loop use only local context-continuation guards, with no accumulated-context reauthorization. Any newly acquired data still requires its own scoped read checks. There is no separate original-reply audience proof, and compacted history is not a permission receipt for a new loop.
5. **Remember why the model can use the data.** `ContextScopeAccumulator.note` raises sensitivity with `max`, unions compartment/Project requirements and tracks trusted resource/version records. Sources cannot silently mix workspaces. For shared optional context a candidate's text **and** evidence must pass before either enters this state. A missing optional voice block is recoverable; loss of invocation authority is not.

## 2. Once-per-loop context admission and independent live tool checks

```mermaid
flowchart TD
    A[Prepared prompt before agent loop] --> B[Once admit live authority, input sources and retained reads]
    B -->|Admitted| Q[Verify turn is active and output belongs to original chat]
    Q -->|Bound and open| C[Model produces output]
    C -->|Retry, replacement, compaction, recovery or empty synthesis| Q
    C -->|Tool call| D{Confirmation required?}
    D -->|Yes| E{Approved to proceed now?}
    E -->|No| N[Denied or pending: no invocation now]
    D -->|No| F[Wait for execution slot]
    E -->|Yes| F
    F --> G[Refresh: verify live authority against pinned ceiling]
    G -->|Valid| H[Run scoped tool with its own resource and operation checks]
    H --> I[Refresh authority on return, including on error]
    I -->|Valid| J[Process tool result and source evidence]
    J --> Q
    C -->|Reply or stream event| K[Verify turn is active and output belongs to original chat]
    K -->|Admitted and locally bound| L[Release original output without recipient authorization]
    L --> O[Release final pending frames before admitted-reply persistence]
    O --> P[Persist admitted reply with full lineage without renewed permissions]
    P --> R[Later history reads independently check viewer and sources]
    B -->|Refused| X[Refuse affected operation or stop failed execution]
    Q -->|Stopped, disposed or binding failed| X
    G -->|Refused| X
    I -->|Refused: effect may have happened| X
    K -->|Refused| X
```

**Refresh is an automatic server operation at a live authority boundary, not a model tool, timer or request for higher privileges.** For eligible native original-reply loops, accumulated context has that live boundary once at loop start, not on subsequent model passes. The implementation uses branded `createLoopInputAdmission` to wrap the existing full initial authority/source/retained-read check. After success, each model handoff uses only a local context-continuation guard. There is no context reauthorization after revocation within the same loop, including retries, provider replacements, compaction, recovery and empty synthesis. A new loop or turn gets fresh admission. New scoped reads and live tool dispatch/return remain independent and can refuse after revocation, so this is not a promise that all operations finish.

Original native web reply output is not a separate audience or live context boundary. Local execution/destination/ceiling and sink bindings, Stop, disposal and sticky local refusal still apply at each handoff, without a cached audience proof. At independent live boundaries such as loop entry and tool dispatch/return, the authority lease reads current session/credential, membership, assistant, scope and applicable policy/destination facts. This differs from the structural turn-ownership lease used to save an admitted original reply. It asks whether they *still cover the original ceiling*. A new grant cannot expand this turn. Expiry, revocation or an unverifiable check that invalidates the lease stays invalid for this invocation; a new turn must resolve authority again. If a write was already dispatched, a failed return check does not undo it and must not cause automatic replay.

Three decisions should not be conflated:

1. **Confirmation** asks whether this action may proceed. A pending request is not execution. Approval is not a data grant; the live dispatch check comes **after** the wait.
2. **Loop-input admission** asks once whether an eligible native original-reply loop may use its accumulated sources and retained initial reads under current authority. The branded `createLoopInputAdmission` callback retains that admission for the loop, not a reusable audience proof. Later passes, including tool-result continuations and provider replacements, use only local continuation guards. Newly acquired data still requires its own scoped read/result checks. Other profiles and fallbacks remain live by default, including provider-owned input admission where applicable.
3. **Original-reply release** checks local identity, ownership and cancellation, not whether the stored audience may receive the accumulated sources. Eligible native web turns have no separate original-recipient/stored-audience authorization at model dispatch, output staging or physical release. There is no audience proof cache. Newly read tool sources pass their own live tool/read and result checks, not repeated accumulated-context admission or a separate reply-audience proof. Shared-room read limits, optional context source admission and Page anchor/input-source checks remain context-read limits. Saving this admitted original reply has no renewed accumulated-context, recipient, current membership or source-retention authorization. Later history reads remain live decisions. Other channels and fallback policies are unchanged. These checks do not promise database snapshot atomicity.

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

### Which code checks what at each boundary?

| Boundary | Decision and failure behavior |
| --- | --- |
| Eligible native loop entry | The plan wraps the existing full `admitModelInput` check in branded `createLoopInputAdmission`, bound to the original execution and accumulator. Once at loop start it checks current authority, source evidence for the **caller** and retained initial reads (including the specialized native Page path). Even without source pointers, initial admission checks live authority. With sources it rejects foreign-workspace pointers and uses native evidence acquisition or source lineage checks, including application/external ancestors where required. Evidence races during this initial check may retry the **proof** or refuse, never replay a tool. There is no separate original-recipient/stored-audience proof. |
| Subsequent model handoffs in that loop | Only the local context-continuation guard applies, including after tools and during retries, provider replacements, compaction, recovery and empty synthesis. Revocation does not cause accumulated-context reauthorization within the same loop. Stop, disposal, execution/destination/ceiling and sink bindings remain enforced at each handoff. New data acquisition has its own live read checks. New loops/turns require fresh full admission. Other profiles and fallbacks retain default live input checks, including provider-owned admission where applicable. |
| Tool name and arguments | The executor looks up the registered tool, checks required capability, parses the schema and calls `toolInputScopeRefusal` **before asking for approval**. Explicit read labels must fit the destination and read ceiling; authored labels are checked against the assistant's write axes. A call by ID with no explicit labels still has resource checks inside the scoped store. Connector exposure is a separate audience check: labelled connectors need membership/mutation reach and applicable Project scope; seeing a connector does not classify everything in its upstream account. |
| Confirmation and dispatch | Dynamic `resolveConfirmation` or static `requiresConfirmation` selects whether to ask. An applicable workflow grant can allow/block an ordinary confirmation, not `durable_attended`. Durable attended calls require a recorded approval and explicit allow. A call queued for later approval is not executed now. After confirmation and the execution-slot wait, `authority.execute(invoke)` checks live authority. The native prepared-tool wrapper also binds original actor, assistant, workspace, session and execution, and reapplies canonical access plus any narrower enclosing scope. The generic executor has a no-authority fallback; it is not the native path described here. |
| Return from tool | The lease checks on success **and on throw**. Loss of authority after dispatch makes the result unsafe to return; a mutation may already have happened. On a verified return, `admitToolResultScope` checks trusted result scope for the destination and applicable actor/source visibility **before** observers receive it. Successful admitted evidence joins the accumulator; only then is a result rendered for subsequent model input. An out-of-scope request/result can be a tool error; an authority-boundary failure is fatal to this context. |
| Emit, stage, publish | The kernel ties the event to its original execution, accumulator and sink. Native original-reply calls use the local original check, not full delivery-audience authorization. `authorizeBufferedDelivery` checks only identity, ownership and cancellation, with sticky refusal and disposal enforced. Local execution/destination/ceiling bindings remain. There is no separate audience authorization at staging or physical release, including for newly read tool sources. Generic `authorizeDelivery` remains for other policies. Final pending frames are released before admitted original-reply persistence. The owner-only transaction-local SQL frame persists full lineage with canonical structural, lease, Stop and completion checks, not current membership or source-retention authorization. Technical storage failure can leave a visible but unsaved answer without retracting released text. Later history reads check current viewer and source authority and may hide a saved reply after refresh following revocation. |

### What a live “refresh” reads and compares

This describes live boundaries such as initial native loop admission, new scoped
reads and tool execution, not subsequent model passes, original-reply saving or a pre-release context
recheck within an already-admitted eligible native loop. Other profiles and
fallbacks retain their default live model-input boundaries.

```mermaid
flowchart TD
    A[Authority boundary on original invocation] --> B{Lease previously invalid?}
    B -->|Yes| X[Refuse and never revive this lease]
    B -->|No| C[Read current session authority facts for the original IDs]
    C --> D{Credential, session binding, assistant workspace, policy and destination still valid?}
    D -->|No or unverifiable| X
    D -->|Yes| E[Recompute live ceiling using current membership, edges, expiry and assignment]
    E --> F{Current ceiling contains the pinned starting ceiling?}
    F -->|No| X
    F -->|Yes| G[Proceed under original ceiling only]
    G --> H[Independently check the sources, operation or recipient for this boundary]
```

`readSessionAuthorityFacts` calls `read_session_authority_facts(...)` for the pinned workspace, acting human, executing assistant and conversation, with native credential identifiers where supplied. The session lease checks the session's owner/binding, channel/anchor, visibility, clearance and lock, the executing assistant's workspace, credential currency, pinned policy metadata and any bound destination. It resolves live access from these facts; a native source acquisition can supply the facts in the **same statement** rather than doing two independent reads. Opaque callbacks can require extra checks. `accessCeilingContains(current, starting)` compares read and mutation reach, clearance, Projects, assistant visibility and reachable v2 department tiers. Removing mutation authority alone can invalidate a lease even when read authority remains. A changed pinned policy epoch can also invalidate it even if a label comparison alone would pass. No TTL, client notification or permission-refresh tool is required.

| Change during an open turn | Consequence at the next relevant boundary |
| --- | --- |
| Add a department edge | Never widens the running turn. If all pinned facts remain valid, the old ceiling continues; a policy invalidation may instead stop it. A new turn resolves effective access again, still within its session binding. |
| Remove a reachable department edge, lower the assistant's tier, or let an edge expire during confirmation | Live ceiling no longer covers the pinned one. Refuse before invocation, even if the user just pressed Allow. Restoring the edge afterwards does not revive the failed lease. |
| Credential revoked or stored destination no longer verifiable | Refuse the affected live boundary; an earlier successful read or tool approval is not a substitute. Already-admitted eligible native context continuation and original-reply presentation may continue, subject to local bindings and Stop/disposal. New reads and tool operations may still refuse. |
| Source reclassified after it was read, but the actor's membership is unchanged | A lease check alone is insufficient at the next live source boundary. Re-admit at current requirements for new tool/read boundaries or later history reads, not saving the admitted original reply. Subsequent model passes in an admitted eligible native loop do not reauthorize accumulated context. Already-admitted original-reply output is not rechecked solely because the source changed after admission. |
| Revocation races an in-flight write | If the return check fails, withhold the result; the effect may have committed. Do not claim “not executed” or automatically retry. Bytes already delivered before revocation are not recalled. |

### Other actions named refresh

- **Feed → Action permissions:** refreshes the displayed connector/tool policies on visible focus, visibility change or the approvals-refresh event. Retry repeats a failed read; saving reloads that connector's tools. This is a UI resource reload, not a chat authority check.
- **Workspace Access → Refresh reviewer:** `access.request.assign` is a separate administrative command for a pending department read request. It recomputes the eligible approver and refreshes/replaces the approval payload (or supersedes the pending approval when no approver remains). It records `access.reviewer.refresh` when it updates the assignment. Only a separate approved decision creates a read grant. Neither pressing Refresh reviewer nor approving a tool call upgrades the current chat ceiling.

### Worked trace: a shared assistant is not a shared identity

Suppose Alice has a Sales edge, Bob has a Finance edge, and their assistant has both, at sufficient tiers. In separate private turns in the same workspace, the same `listTasks` tool can return General + Sales for Alice and General + Finance for Bob. Knowing a Finance task ID does not make the row readable to Alice. The unassigned workspace admin's General clearance does not supply Finance membership either. Now revoke Alice's Sales edge after tool discovery: the previously bound tool cannot execute with its old authority. Restore the edge after that refusal: **the old lease still fails**, whereas a fresh turn resolves again. These cases, including timed expiry and a downgrade on the assistant side, are exercised in the repository's [department execution fixture](../../../packages/api/src/context-scope/__tests__/department-execution.integration.test.ts); it uses a messaging identity and the shared scope/tool kernel, not the web transport.

## Source map

| Question | Implementation |
| --- | --- |
| Where are scope and audience bound? | [`routes/chat.ts`](../../../packages/api/src/routes/chat.ts) (`runTurn`, new vs existing binding); [`execution-context.ts`](../../../packages/api/src/context-scope/execution-context.ts) (`resolveExecutionContextSystem`) |
| How are Team, Project and row rules decided? | [`resolve-turn-scope.ts`](../../../packages/api/src/context-scope/resolve-turn-scope.ts) (`automaticContextAccess`, `projectRoomAudienceCeiling`); [`department-resolver.ts`](../../../packages/api/src/context-scope/department-resolver.ts) (`resolveDepartmentReadGrant`); [`reference-predicate.ts`](../../../packages/api/src/context-scope/reference-predicate.ts) (`explainRead`) |
| What is in the prompt? | [`routes/chat.ts`](../../../packages/api/src/routes/chat.ts), especially `viewerCtx` and its memory/file readers |
| Where are model and tool calls checked? | [`query-loop.ts`](../../../packages/agent-runtime/src/engine/query-loop.ts) (`assertModelInputPreparation`), branded [`loop-input-admission.ts`](../../../packages/agent-runtime/src/engine/loop-input-admission.ts) (`createLoopInputAdmission`); [`tool-executor.ts`](../../../packages/agent-runtime/src/engine/tool-executor.ts) (confirmation and `authority.execute`); [`agent-access-tools.ts`](../../../packages/api/src/context-scope/agent-access-tools.ts) (`bindToolsToAgentAccess`) |
| What refreshes and what is pinned? | [`authority-lease.ts`](../../../packages/api/src/context-scope/authority-lease.ts) (`createAuthorityState`, `createSessionAuthorityLease`); [current action and delivery contract](../../action-permission-snapshots.md) |
| Where are local original-reply and other delivery policies checked? | [`admission.ts`](../../../packages/api/src/context-scope/admission.ts) (`createTurnDeliveryAdmission`, `authorizeBufferedDelivery`, `authorizeDelivery`) |
| How does the database filter rows? | [`access-predicate.ts`](../../../packages/api/src/db/access-predicate.ts) (`buildAccessPredicate`, `buildDepartmentReadPredicate`); [`client.ts`](../../../packages/api/src/db/client.ts) (`applyRLSGucs`) |
| What is captured or omitted during a read? | [`optional-context.ts`](../../../packages/api/src/context-scope/optional-context.ts); [`context-scope.ts`](../../../packages/agent-runtime/src/security/context-scope.ts) (`ContextScopeAccumulator`); [`index-caps.ts`](../../../packages/api/src/turn/index-caps.ts) |
| What facts are refreshed and compared? | [`session-authority-facts.ts`](../../../packages/api/src/context-scope/session-authority-facts.ts); [`access-ceiling.ts`](../../../packages/agent-runtime/src/security/access-ceiling.ts) (`accessCeilingContains`); [`policy-epoch.ts`](../../../packages/api/src/context-scope/policy-epoch.ts) |
| How are tools and results bounded? | [`prepare.ts`](../../../packages/api/src/turn/prepare.ts) (`captureTurnModelPreparation`); [`tool-scope.ts`](../../../packages/agent-runtime/src/security/tool-scope.ts); [`connector-exposure.ts`](../../../packages/api/src/context-scope/connector-exposure.ts) |
| What happens at provider dispatch, output and publication? | [`kernel.ts`](../../../packages/api/src/turn/kernel.ts) (`runAssistantTurnLoop`, `publish`); [`model-source-authority.ts`](../../../packages/api/src/application-platform/model-source-authority.ts); [`original-reply-admission.ts`](../../../packages/api/src/turn/original-reply-admission.ts) |
| What is Refresh reviewer? | [`workspace-access.tsx`](../../../apps/app-web/src/components/workspace-access/workspace-access.tsx) (`access.request.assign`); [`service.ts`](../../../packages/api/src/workspace-access/service.ts) (`attachApproval`) |
| What does the UI refresh? | [`feed-action-permissions.tsx`](../../../apps/app-web/src/components/feed/feed-action-permissions.tsx) (`usePermissionRefresh`, `ConnectorPermissions`) |

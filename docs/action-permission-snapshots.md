# Current action and delivery admission

The architectural rebuild removes the unused action snapshot cache, execution
snapshot provider and permission-invalidation subscriber. Native chat constructed
these objects but the tool executor never selected them. The production action
contract remains with the actual tool executor and invocation lease.

Every tool action checks live authority after queue or confirmation waits and
checks it again on return. Each action retains its original maximum scope and
identity. Grant expiry is observed from live facts without a timer or notification.
A revoked action cannot start; an effect that may already have executed is never
automatically replayed. A permission change does not convert completed work into
an unexecuted action. Stop abandons the wait according to the existing tool contract.

Eligible native web turns use one `TurnDeliveryAdmission` in
`packages/api/src/context-scope/admission.ts`, bound to the original execution,
accumulator and stored destination. Scoped reads remain restricted. The implementation uses
branded `createLoopInputAdmission` to wrap the existing full authority,
input-source and retained initial-read check once at the start of each eligible
native original-reply agent loop. Later model handoffs use only local context
continuation, not accumulated-context reauthorization, even after revocation.
Retries, provider replacements, compaction, recovery and empty synthesis stay
in that admitted loop. A new loop or turn gets fresh admission.
There is no separate original-recipient/stored-audience authorization
at model dispatch, output staging or physical release, and no cached audience
proof. Native original-reply calls use a local original check instead of full
delivery-audience authorization. `authorizeBufferedDelivery` checks only identity,
ownership and cancellation, with sticky refusal and disposal enforced. Generic
`authorizeDelivery` remains for other policies.

New data passes its own live scoped read and tool-result checks, not another
accumulated-context admission or a separate reply-audience proof. Tool dispatch
and return remain live and may refuse after revocation, so not all operations
are guaranteed to finish. Shared-room read restrictions, optional
context source admission and Page anchor/input-source checks remain context-read
limits. Local execution/destination/ceiling and sink bindings, Stop and disposal
remain enforced at every handoff. Revocation after loop input admission does not
trigger context reauthorization in that loop or independently block original
reply release. This does not authorize forwarding.

Final pending frames precede original-reply persistence, not a renewed live
retention/publication permission check. Revocation alone does not prevent saving.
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

Later history reads independently check current viewer and source authority, so
a saved reply may be hidden after refresh following revocation. Other profiles,
channels and fallbacks retain their default live checks. See
[native web reply authorization](chat-reply-delivery.md#native-web-reply-authorization).

The former proposal to switch immutable executions between tool actions was
never enabled. Tool dispatch and return preserve their live SQL/source/credential
rules; original-reply presentation follows the separate policy above.
Historical migration 8208 remains immutable. The authenticated forward migration
retires its four unused notification triggers and their producer function.

Coverage: actual tool-executor authority and Stop tests, session authority
expiry/revocation integration tests, and delivery identity/disposal/race tests.

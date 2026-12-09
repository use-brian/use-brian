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
accumulator and stored destination. Scoped context reads and current authority,
input-source and retained initial-read checks remain live on every model pass,
including recovery/empty-turn synthesis. Model preparation explicitly checks live
authority. There is no separate original-recipient/stored-audience authorization
at model dispatch, output staging or physical release, and no cached audience
proof. Native original-reply calls use a local original check instead of full
delivery-audience authorization. `authorizeBufferedDelivery` checks only identity,
ownership and cancellation, with sticky refusal and disposal enforced. Generic
`authorizeDelivery` remains for other policies.

New tool sources pass live tool/read checks and next model-input source admission,
not a separate reply-audience proof. Shared-room read restrictions, optional
context source admission and Page anchor/input-source checks remain context-read
limits. Local execution/destination/ceiling bindings and Stop remain enforced.
Revocation after input admission does not independently block original reply
release, but each next model pass remains live. This does not authorize forwarding.

Final pending frames precede independent live authenticated retention/publication,
which may impose audience constraints. Failure may leave a visible but unsaved
reply and an error. Later history reads independently check current viewer and
source authority. Other channels and fallback policies are unchanged. See
[native web reply authorization](chat-reply-delivery.md#native-web-reply-authorization).

The former proposal to switch immutable executions between tool actions was
never enabled. Tool dispatch and return preserve their live SQL/source/credential
rules; original-reply presentation follows the separate policy above.
Historical migration 8208 remains immutable. The authenticated forward migration
retires its four unused notification triggers and their producer function.

Coverage: actual tool-executor authority and Stop tests, session authority
expiry/revocation integration tests, and delivery identity/disposal/race tests.

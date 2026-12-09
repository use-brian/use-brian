# Product handoff: when reply authorization takes effect

## Selected native web policy

The selected code and diagram contract removes the separate original-recipient /
stored-audience authorization step before generation. Scoped context reads and
current authority, input-source and retained initial-read checks remain live on
**every model pass**, including recovery/empty-turn synthesis. Model preparation
explicitly checks live authority.

There is no separate reply-audience authorization at model dispatch, output
staging or physical release, and no cached audience proof. Native original-reply
calls use a local original check rather than full delivery-audience authorization.
`authorizeBufferedDelivery` checks only identity, ownership and cancellation,
with sticky refusal and disposal enforced. Generic `authorizeDelivery` remains
for other policies. This is not a database snapshot atomicity guarantee.

## Expected outcomes

| Case | Contract |
| --- | --- |
| Access revoked or source reclassified while generating from admitted input | Remaining original output, including buffered frames, can be released without fresh recipient authorization. Each subsequent model pass still checks current authority, sources and retained reads. |
| A tool supplies a new source | Live tool/read checks and next model-input source admission apply, not a separate reply-audience proof. Tool dispatch and return authority remain live. |
| Private chat | Local bindings keep the reply in the original session and destination. This does not authorize forwarding elsewhere. |
| Shared room or Page thread | Shared-room read restrictions, including exclusion of user-private context and shared Project limits, remain. Optional context source admission and Page anchor/input-source checks remain context-read limits, not a new reply-audience step. |
| Recipient or destination changes | Local execution/destination/ceiling bindings remain enforced. A new destination is outside this original-reply policy. |
| Retention/publication fails after generation | Release final pending frames first, then attempt independent live authenticated retention/publication, which may involve audience constraints. A visible answer can have no saved reply and an error. Released bytes cannot be retracted. |
| Saved reply read later | Current viewer and source checks still apply. Neither original presentation nor successful retention authorizes a later history read. |
| Stop, disposal or local binding failure | Prevent further release. Sticky refusal remains enforced. |

Organization isolation, department restrictions on reads and tool permissions
remain. Other channels and fallback policies are unchanged. Retention/publication
and later history remain separate live decisions, not qualifications on physical
release of final frames.

See [the turn architecture](chat-turn-permissions.md) and
[the delivery diagram](../../chat-reply-delivery.md#native-web-reply-authorization)
for the model-pass, presentation and retention boundaries.

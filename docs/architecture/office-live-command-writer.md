# Office interactive command writer

Interactive REST commands, offline reconnects and PDF asset admission must not write only to
SQL while an editor holds an older in-memory Y.Doc. Otherwise its next ordinary
WebSocket edit can overwrite the successful REST command.

## Coordinated writes

When doc-sync is configured, the API sends these commands to its authenticated
`/internal/office/command` endpoint. A transport/server failure never enables the
SQL fallback. An explicitly unconfigured deployment retains the existing REST
fallback.

The command endpoint serializes REST senders per artifact. The service secret
proves transport identity only: current user Edit access and active lifecycle are
checked before opening the room and again before writes. Every command, including
batch children, must use that manual/offline user actor. The public API stamps
both outer and nested actors from authentication rather than trusting input.
Current recipients are revalidated before persisted state is integrated or a
command is published.

Commands enter the same Y.Doc that already contains received WebSocket edits.
Acknowledgements include persisted snapshot, sequence, base version and hash.
Retrying the identical command ID and payload repairs a lost acknowledgement;
reusing an ID for different intent or applying a new stale-sequence command is a
conflict.

Offline groups use the same authenticated endpoint and per-artifact queue. Stage
and preflight the complete group before publishing any operation. All outer and
batch-child actors are authenticated offline users. An identical complete retry
is acknowledged without replay. A mixed old/new group is ambiguous under a live
room revision clock and requires the existing recovery path rather than assuming
that an old partial acknowledgement included intervening edits. The legacy SQL
fallback remains available only when coordination is explicitly unconfigured.

## Canonical snapshot storage

A job's captured labels are not permission to drop later classification. After
monotonic scope lifting, reread the current active artifact and retain its complete
sensitivity, compartments and projects. Store new canonical JSON with that scope,
without widening the invocation's read ceiling or relabeling prior immutable files.
Use `/office/anchors/<artifact-id>/<version>-<hash>.json`: existing anchor RLS binds
access and mutation to the artifact even before the version record is committed.
The version CAS, current source/role/hold checks and room acknowledgement remain
independent publication fences.

## Persistence fences

Normal room flushes reconcile same-base canonical state and compare-and-swap the
SQL sequence. A competing write causes a bounded reread/merge/retry, not a stale
whole-file overwrite. Candidate merged snapshots are preflighted before broadcast.

Legacy uncoordinated Document commands rewrite the XML fragment, so blindly
merging their divergent histories can delete unrelated live paragraphs. Reject
that case without changing either writer's data. Interactive Document commands
instead enter through the authoritative room. Independently versioned snapshot
replacement still requires its exact immutable-head proof, never adopts a newer
head implicitly, and persists the exact room history before acknowledgement.

PDF image/signature admission may advance the base. Placement therefore rereads
the canonical snapshot/sequence, validates the admitted image and selected page,
and uses that current identity. Ownership/role/expiry changes cancel an in-flight
upload or pending confirmation. A canceled signature confirmation never places a
signature.

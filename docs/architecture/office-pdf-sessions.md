# Office PDF session boundaries

PDF editing sessions are private, temporary sessions, not durable shared Office
files. The conversation routes deliberately reject `mode = 'session'`. The editor
must explain expiry and downloading/saving rather than offer a permanently
disabled shared-chat composer. Comments and sharing remain unavailable.

## Source identity

Intake and every subsequent child read/write verify the admitted source proof.
A background embedding retry used to invalidate that proof because it hashed the
entire source row, including embedding-error timestamps and `updated_at`.

New captures use `pdf_intake_source_version(jsonb)` with a `pdf-source-v2:` prefix.
The same SQL function computes both capture and current-source identities. Only
embedding output (`embedding`, model/timestamps/failure fields and `content_hash`,
which hashes embedding text) and the generic update clock are excluded. Source
content, storage pointers, metadata, ownership, classification, context, lifetime
and the monotonic canonical `scope_version` remain bound. Source/asset bytes also
have independent SHA-256 verification. Current principal and permanent-hold
checks are unchanged. Restoring a source's former title, classification or hold
flag does not revive a stale proof: its canonical scope version has advanced.

Legacy admissions retain their original full-row proof. The migration neither
rewrites immutable intake bindings nor revives already-stale sessions; those
sessions must be recreated from a currently accessible source.

## Monotonic binding scope and canonical files

A stronger admitted asset lifts both the session root and all its existing
private file bindings in one owner-only SQL operation. Retain binding identities,
source/asset holds and expiry; never lower labels or revive an invalid source.
The repair migration only reconciles eligible, unexpired lagging bindings.

Recorded session snapshot/release files use the current private PDF-owner gate,
including source validity, holds and expiry. They must not use the durable
shared-anchor gate, which deliberately rejects session roots. Durable file
visibility is unchanged.

## Browser projection and manual edits

Text/date contents are explicit local drafts. Applying a draft uses an atomic
canonical remove/add batch with the same overlay ID, geometry and metadata, and
an expected snapshot hash. Typing alone emits no mutations. Read-only, expired
and pending states cannot submit. Images and approval-bound signatures never use
this replacement path.

The PDF source bitmap keeps its aspect ratio when the editor narrows. Canvas CSS
must not combine a constrained width with a fixed pixel height. Inspector and
thumbnail rails respond to the actual editor container, not just the viewport;
compact page navigation remains available when desktop thumbnails are hidden.
Annotation content rotates with the source page without squeezing its local text
plane into the rotated bounding box. The same centered plane applies to native
form widgets. PDF.js leaves form appearances to these canonical HTML controls,
rather than repainting old source values underneath them. Radio controls use
explicit widget export values, and option lists admit arbitrary allowed subsets.
The shared multiple Select exposes the current choices and allows toggling them
by touch or keyboard. Each edit saves the selected subset in source option order.
Read-only, expired, pending and empty controls cannot write.
Shared fields may declare widgets on several pages; render and index every widget
page, not just the page containing its field declaration. Clean text drafts follow
canonical refreshes; merely focusing/blurring must not
submit an obsolete value. Phone navigation reserves the global capture dock.

## Flattened output and saved copies

Remove original widget annotations before copying source pages into a fresh PDF,
then draw canonical fields. Flattening old appearances and covering them with
white paint retains old values in searchable text. Regressions also inspect
unreferenced appearance streams. Ordinary page content remains intact: field
replacement is not a general PDF-redaction tool.

Each explicit browser Save to Files selects a unique output directory with the
requested filename. Later copies must not collide with an earlier immutable
byte/scope binding; the output reuse guard must remain strict.

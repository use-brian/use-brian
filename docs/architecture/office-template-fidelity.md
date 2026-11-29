# Office template export fidelity

## Library actions and navigation

Published templates expose a full read-only viewer and a Create template from
published version action. Both bind an explicit admitted version belonging to
the selected registry, never the mutable authoring draft. Copying creates an
independent unpublished registry and editable draft, retaining source resources,
reviewed fields, slide recipes, and classification floors through normal Office
admission. Source access is checked again before the copy is initialized.
Published-template media reads bind the resource to the admitted version rather
than requiring it to remain in the mutable authoring draft.

Files and Templates expose accessible per-card selection, select all eligible
visible items, clear selection, and a single Move to Trash action. Trash uses
the existing authorized lifecycle endpoints. Successful items leave selection;
failed items remain selected with an error for retry. Selection belongs to the
current viewer, workspace, filters and currently authorized collection and clears
when that ownership changes. Trashed and retained items are not trash candidates.
The Templates/Trash switch keeps trashed templates out of the active grid while
retaining their restore path.
Selection uses the shared neutral checkbox at 14px, with no filled backing tile
over the preview. Card controls retain a transparent 44px target on phones and
tablets and a compact 28px target on desktop; keyboard focus stays visible.

File and template Trash views support the same per-card and select-all selection.
Their bulk actions are Restore and Delete permanently, including retained items.
Permanent deletion requires a dialog that lists the selected names and an exact
typed confirmation of the localized Delete permanently label. Changing viewer,
workspace, filter, selection or collection authority invalidates that confirmation.
Both actions use the existing authorized lifecycle endpoints and preserve failed
items for retry, including items protected by holds or template dependencies.

The presentation thumbnail rail has a bounded grid row and independent vertical
scrolling on desktop. Its horizontal phone filmstrip retains native touch panning.
Selecting slides through keyboard or canvas navigation keeps the active thumbnail
visible without scrolling the surrounding Office shell.

The existing Office workflow imports editable DOCX templates into the canonical
document model, fills their placeholders, and exports through the existing DOCX
and LibreOffice PDF generators. Reference PDFs are comparison inputs only.

## Chat template discovery

Native attended personal web chats create template-derived Office jobs through
one app-role transaction, rather than the legacy shell/job pair. The host checks
the execution identity and live persisted chat binding, records its bounded
authoring authority and source fingerprint, and revalidates those at claim and
publication. A General template's inherited placement stays General when the
turn adds no department; this does not grant membership in the assistant's home.
Department and Project floors, private sources, and turn evidence remain binding.
Changed chat context, revoked membership, held/changed sources or a narrower
current authoring ceiling prevent publication. Human form jobs retain their
authenticated-session binding; chat jobs cannot manufacture that proof.
The session authority lease exposes a detached host-only native credential
snapshot separately from durable source evidence. A first user turn may still
have an unlocked construction snapshot: Office checks the live, now-locked chat
inside its transaction and the original authority lease again. This does not
make an invocation-only source eligible for generic durable replay.

Chat exposes a read-only `listOfficeTemplates` tool for finding currently
published templates by family and name. It returns registry and published-version
IDs separately; `createOfficeArtifact.templateId` binds the published-version ID,
never the registry or editable draft ID. Discovery uses current application-role
RLS and the active turn's clearance, department and Project ceilings across the
template, draft, bundle and referenced resources. It returns bounded metadata,
not bundle bytes or unpublished drafts, and contributes the returned scopes to
the turn's evidence. It grants no new access.
The tool is registered in both Office governance catalogs as a read operation
with the existing allow/ask/block policy handling and a human-readable display
name. Registry integrity tests cover the advertised and boot-injected vocabulary.

Office read observations retain the content identity captured at admission, rather
than borrowing the artifact's latest head when a reply is published. This permits
an inspect → revise → inspect turn to publish its earlier and later reads without
invalidating itself when the authorized revision completes. Current principal,
policy, classification and held checks remain binding; revoking and restoring
access never revives a previously held observation.

Creation tool descriptions direct named-template requests through discovery.
An unavailable source gives an actionable discovery instruction rather than an
opaque exception. A read-only inspection or failed creation is never described
as a queued or completed document. Discovery does not reserve quote numbers;
monthly numbering requires existing records or an explicit user-supplied number.

## Native import identity

The existing-file picker uses the shared Select and keeps its label visible.
Each admitted choice shows its source classification. The picker is disabled
while choices load, when they are unavailable, and while import is submitted.
Device upload remains available when there are no existing choices.

DOCX/XLSX/PPTX imports with a Brian canonical part must adopt the host's new
artifact, workspace, template binding and title. Embedded source identity is not
an import destination. Preserve content, formatting, formulas, notes and source
culture; validate the rebound snapshot. Native validation reparses intentionally
retain original package identity so round-trip checks remain exact. Neither path
grants access to resource IDs serialized inside a package.

## Sections

DOCX import retains each paragraph section boundary and the final body section.
The section properties describe the content before that boundary. Mixed page
sizes, margins, header/footer edge distances, and section-local header/footer
relationships survive import and native export. Missing header/footer references
inherit the preceding section's selected part; an explicitly empty part clears
it. A blank paragraph used solely to carry a section boundary must not become an
extra body paragraph. A final empty section is retained for intentional blank
pages. Legacy snapshots without edge distances keep the existing export defaults.

The canonical model renders sections on separate pages. Other DOCX section-break
types are diagnosed as normalized rather than silently claimed to be preserved.

## Table row heights

Fixed DOCX row heights retain an explicit `heightRule: exact` alongside the
existing `minHeightPt` numeric height. Missing rules keep legacy minimum-height
behavior. Native export writes the corresponding Word height rule. Layout uses
the fixed height without expanding it for text, and previews clip overflowing
cell contents in rows whose full span has fixed heights. This keeps following
rows and paragraphs at their authored positions.

The live document editor retains the row height rule in its collaborative
schema. Pasting text into one table-cell paragraph replaces text directly in
that paragraph, preserving its destination typography and cell boundary, even
when the clipboard also supplies HTML. Multiline text inserts literal line breaks;
it must not promote pasted cell paragraphs into body content or treat CSS strings
as canonical run formatting.

## Verification

Local native downloads and PDF previews preserve the artifact's current
sensitivity. The permission-filtered artifact projection includes that tier;
File actions uses it for both review and release, with a confidential fallback
for older metadata. A local download must not request an implicit downgrade to
internal. Server review still rejects stale or broader destinations, and output
retention and access checks remain unchanged.

Local Document editing preserves a canonical run through cell paragraph splits,
full-cell deletion, and Find/Replace to an empty value. A split keeps the source
typography on empty paragraphs and restores a fresh `officeRun` stored mark after
changing paragraph attributes. An emptied local text block retains an empty run
as its style anchor. Native typing into an empty Office block consumes that
anchor and creates a fresh marked run. Existing unmarked saved or remote text is
never repaired by this editor behavior; the persistence decoder remains strict.

Generic document construction sends a closed JSON Schema to the provider. The
root object permits exactly `title` and `values`; the nested `values` object
permits exactly the template's discovered placeholder names. Both objects set
`additionalProperties: false`, and every discovered name is listed in `required`.
An optional value remains an empty string rather than an omitted key. This
keeps the Office request compatible with strict structured-output providers and
the constructor's existing exact-field validation.

Regression fixtures exercise mixed page sizes, distinct and inherited footers,
empty final sections, and native XML after removing the canonical custom part.
For template acceptance, export through Office, render every PDF page, compare
against the reference at a fixed resolution, and adjust the editable template or
existing generator. Semantic round-trip success alone is not visual equality.

Document PDF failures keep their underlying renderer cause in server diagnostics.
The member-facing receipt contains only Brian's existing failure code and safe
message. The shared renderer already bounds vendor stderr to its final 2000
characters; retaining that cause makes service-only startup failures diagnosable
without exposing vendor output in the document UI.

Native PDF export restores canonical page dimensions when LibreOffice rounds or
snaps a custom size by at most half a point. The correction changes page boxes
only and retains the original upper-left content origin, fonts, vectors, and
annotation coordinates. It never rescales page content. Larger size differences,
rotated pages, and deliberately cropped pages are outside this rounding repair.

A cell's explicit `wrapText: false` survives native DOCX export as `w:noWrap`.
The editable canonical part alone is insufficient: external office renderers
must receive the wrapping policy in the ordinary WordprocessingML cell properties.

Guided template setup creates an editable starter, not a bespoke AI-authored
layout. Document and spreadsheet starters include a real `{{CONTENT}}` field.
Usage instructions stay in registry metadata and are not fixed customer-facing
content in the starter. After publishing, an accessible success status persists
until content or routing changes; another publication requires an edit. An edit
made while compilation runs must not be acknowledged as already published.

An admitted template keeps its linked active authoring draft editable for the
next version. Routing reads and reviewed routing saves accept both draft and
admitted registry states, subject to the same linked artifact and current SQL
read/mutation authority. Deprecated, trashed, retained, purged, missing or held
sources remain unavailable. Saving draft routing does not modify the current
admitted version's field schema or bundle. Publishing appends another immutable
version and advances the registry head through the existing compile checks.

Office's page setup exposes the existing footer edge distance and a signed left
indent for the footer paragraph. The indent changes the footer text area while
retaining the page margins and body layout. Native DOCX, canonical/Yjs editing,
and preview layout preserve it. Table controls expose minimum/exact row height
so templates can clip an overflowing field in its own row without moving the
following date or location row. Clipboard text remains ordinary editable text.
The paragraph spacing menu accepts fractional point values for exact line height
and space before/after a paragraph, including paragraphs inside table cells.
Numeric edits retain input focus and the collaborative selection while updating
the canonical paragraph attributes. Escape closes spacing and table menus even
when a numeric input is focused; tall menus scroll within the available viewport.

For a no-wrap cell, native Word text uses typographic no-break spaces while the
canonical part retains the original value. Explicit paragraph and line breaks
remain intact. An exact row height controls clipping of excess lines.

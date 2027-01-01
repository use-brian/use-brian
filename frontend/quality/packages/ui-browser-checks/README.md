# Browser checks for operational screens

## Axe incomplete diagnostics

Run `inspectPage` after settling the intended rendered state. By default it
returns the human-readable `issues` and `review` arrays. Pass
`{includeAxeIncomplete: true}` to include `axeIncomplete`, with one entry per
incomplete rule giving its rule ID, total node count and reason buckets. Each bucket counts distinct nodes for `bgOverlap` (background
overlap), `nonBmp` (content axe treats as non-text) or `other` (no recognized
reason). A node may appear in more than one recognized reason bucket.

Each reason can include one representative path of 1-based child-element
ordinals starting at `document.documentElement`, or `null` when a bounded
example could not be resolved in the main document. Paths describe the
scanned state and may change after navigation, opening a different control
or resizing. Reviewers can reproduce that state to find the element. The
structured data omits DOM selectors, page content and raw axe messages.

Keep an explicit empty array for a completed scan with no incomplete findings.
Use `validateAxeIncomplete` when accepting a structured diagnostic from a
test runner. Missing or malformed data fails validation. Incomplete findings
remain open for manual review. An empty array only describes what axe reported.

## Bounded date correction

Start in a settled synthetic edit with all other required fields ready. Use
a locator whose accessible name stays stable when validation changes. Supply
the expected inclusive limit and an outside date in `YYYY-MM-DD` format:

```js
import {assertBoundedDateCorrection} from '@brian-made/ui-browser-checks';

await assertBoundedDateCorrection({
  field: dialog.getByLabel('Payment date', {exact: true}),
  boundary: 'max',
  limit: '2026-11-10',
  outside: '2026-11-11',
  message: 'Enter a payment date on or before Nov 10, 2026.',
  action: dialog.getByRole('button', {name: 'Confirm payment'}),
});
```

Pass `message` for localized correction text referenced through
`aria-describedby` or `aria-errormessage` on the invalid field. The check
samples whether the associated text is visible in the current viewport and
requires the error association and state to clear after correction. Pass
`action` when confirmation must explicitly disable and re-enable. Passing
both asserts both behaviors. The helper fills and blurs the native input,
checks the range violation, and leaves the inclusive boundary filled and valid.
Test other constraints and business outcomes in the owning journey, including
keyboard submission, zero writes while invalid, and one correct write on recovery.

## Text layout

Use `assertTextLayout` on settled, horizontal DOM text in comparable labels.
Choose a line limit that fits the actual data and language. Open the picker
and check that the expected rows arrived before measuring its options.

```js
import {assertTextLayout} from '@brian-made/ui-browser-checks';

await expect(options).toHaveCount(2);
await assertTextLayout(options, {maxLines: 3, keepWords: true});
await assertTextLayout(ledgerDates, {maxLines: 1});
```

The result gives line counts in DOM order. An empty selection, absent
rendered text, hidden overflow cutting through the text or an exceeded
limit fails with a diagnostic that omits the label. Set `keepWords` only
where a run of letters, marks or digits in one text node should stay intact.
Leave it off for scripts and identifiers that can wrap within a run.

A scrollable list can expose more rows. Check both ends separately. Use
`assertInitialReach` for a required action before scrolling. Verify the
complete strings, locale, keyboard path, hit targets and saved result.
These measurements cannot establish contrast, visual hierarchy, full
viewport visibility, input values, truncation in the data or good typography.

## Responsive draft continuity

Start with a selected record and a dirty editor at the wide or narrow layout.
Assert the starting record, edited values and focused field. Then visit the
other layout and return to the exact starting viewport without reopening the
editor. Read the active record or row identity, named draft values and any
observed write counts from the application at each width.

```js
await assertResponsiveDraft(page, {
  read: async () => ({
    scope: await selectedRow.getAttribute('data-record-id'),
    fields: {quantity: await quantity.inputValue()},
  }),
  initial: {settle: () => wideLayout.waitFor(), focus: quantity, action: save},
  steps: [
    {viewport: {width: 390, height: 780}, settle: () => narrowLayout.waitFor(), minimum: 44},
    {viewport: {width: 1440, height: 900}},
  ],
});
```

The last viewport above assumes the page started at 1440 × 900. Supply
layout-specific locators if a deliberate responsive alternative represents
the same focused field or action. A layout wait observes the settled UI
without edits, scrolling or focus recovery. Use stable diagnostic field keys,
and supply `requiredRows` when checking repeated values with stable identities.

The helper checks that the expected control has keyboard focus before measuring
the action. It samples the part of the focused control inside the visual
viewport and its clipping ancestors. A fully clipped control or an opaque
background that covers the sampled area fails the check. A large editor can
remain partially visible. Review the actual focus cue, caret or selection,
small exposed areas, and overlays whose paint is not represented by browser
hit testing separately.

Set `minimum` when the action must be initially reachable before scrolling.
Without it, the Playwright click trial may scroll to the action without
activating it. The helper checks focus identity, draft and reported effects
again after measurement. It restores scroll displaced by a successful
intermediate trial before continuing to the next viewport. The last trial may
leave the action scrolled into view. Keep `read` side-effect free and safe to
call more than once per checkpoint.

The snapshots exercise preservation of one unchanged draft across widths. In
the owning journey, edit again with native keyboard input in the changed
layout and carry that value back across the breakpoint. Where relevant,
assert caret or selection separately. Follow the actual Tab or documented
shortcut path to the action, verify explicit save or cancel, and read back
the result.

## Filtered results and export scope

Settle the actual filtered view, and assert that it shows a matching record and
hides the other controls. Create one synthetic record that only the current view
filters out and another that even the broader export must exclude. Supply a locator
for the complete localized scope cue at the point of download. Open any menu or
confirmation first so the cue is visible without additional scrolling or activation.

```js
import {assertExportScope} from '@brian-made/ui-browser-checks';

await assertExportScope({
  page,
  action: downloadAction,
  cue: periodScopeCue,
  scope: 'broader',
  matching: [visibleId],
  hiddenInScope: [filteredOutId],
  outOfScope: [outsideId],
  readIdentifiers: async download => parseRecordIds(await download.path()),
});
```

Parse the downloaded file's actual record IDs, preserving their full values.
Keep format, scope wording and selectors in the calling test. Repeated
identifiers are allowed for multiple exported lines of the same record.
By default provide all expected record IDs in `matching` and, for a broader
download, `hiddenInScope`. The check rejects any extra records. Set
`exhaustive: false` to check representative IDs for a broader scope. For a
download intended to respect the active filters, use `scope: 'filtered'` with
all matching fixture IDs. The cue is optional for this scope. Supply `activate` to exercise a keyboard or
touch path. The cue check measures rendered text and viewport geometry, with
browser occlusion detection where available. Inspect coverage from the cue's
own generated content, contrast and meaning in the owning journey, across the
relevant layouts and locales.

## Distinguishable record choices

Seed two records with the same localized primary label and different authorized
business context. Open the picker and wait for both choices to settle in view.
Locate each control by user-visible identity. Specify the actual semantic role
and a locator for the distinguishing text. The cue can include the full label.
The helper checks that both choices render their own context before acting and
that each exposes it in its accessible name or through an associated visible
description. For a radio with a separate label, supply its associated label
locator as `label`.

```js
const selectedSummary = dialog.getByRole('status');
const west = picker.getByRole('option', {name: 'Annual review · West Clinic'});
const east = picker.getByRole('option', {name: 'Annual review · East Clinic'});
await assertRecordChoice({
  primaryLabel: 'Annual review',
  selected: {id: westId, control: west, role: 'option', cue: west, context: 'West Clinic'},
  alternative: {id: eastId, control: east, role: 'option', cue: east, context: 'East Clinic'},
  select: (choice, timeout) => choice.tap({timeout}),
  verifySelected: async () => {
    await expect(dialog.getByText('West Clinic', {exact: true})).toBeVisible();
    await expect(selectedSummary).toBeFocused();
  },
  submit: async () => {
    await confirm.tap();
    await dialog.waitFor({state: 'hidden'});
  },
  expectedValue: '125.50',
  read: readBothPersistedRevenueRows,
});
```

The readback returns both actual identities and their associated persisted values
as `[{id, value}]` on every call. Use a fresh read from the owning source that can
run while the picker is open. For a sparse relationship, derive absence from the
observed persisted relationship and use an explicit `null` for the missing value.
Use a fixture where the selected value changes. A deliberate rejection flow
can assert the original failure in `submit`, then correct and send again in
`retry`. The helper reads both records between those steps. For uncertain
outcomes, reconcile through the owning workflow before retrying.

Exercise touch and keyboard separately where supported and check any post-selection
summary needed by the user. The measurement covers DOM text and detected clipping
in the current viewport. Inspect visual meaning, contrast, overlap and locale
behavior in the journey. Values, identifiers and locator strings are omitted from
the helper's errors.

## Check confirmation reach while reading and acting

Use `assertConfirmationReach` at each settled checkpoint in a consequential
confirmation. Specify one dialog, the individual rendered consequences the
user should be able to read there, and any enabled actions expected in view.
`focus` verifies that a particular action already has keyboard focus. The
default action minimum is 44 × 44 CSS px.

```js
await assertConfirmationReach({
  dialog,
  consequences: [scope, amount, correctionLimit],
  identity: {cue: recordReference, expected: selectedReference, alternative: otherReference},
  actions: [cancel, confirm],
  focus: cancel,
});
```

When names can match, provide `identity` with a locator for the distinguishing
text inside the dialog. Keep the locator independent of the expected wording so
a substituted cue can still be found. Provide the exact localized cue for the
intended record and a same-name alternative, including any label in the selected
element. Matching collapses whitespace. Verify the cue at the decision
checkpoint before cancellation or confirmation. The helper reports missing and
alternative identities separately without including record text in errors.

The helper samples text lines in the current main-document visual viewport
and checks ancestor clipping. It checks each action's full bounds and exposed
hit area without moving focus or scrolling. If content needs to scroll, use
real keyboard or touch input and check the relevant consequences and actions
at each stop. An individual paragraph taller than the available region can
be checked at separate stops using locators for its rendered text segments.
Inspect reading order, visual contrast and anything covering the text in the
browser. Separately verify cancel and commit against the authoritative state.

## Check a work record and its persisted history

Use `assertPersistedEffects` when the workflow promises a persisted record change
and append-only business history. Read authoritative records and events freshly
from a bounded, disposable fixture. Include the selected record, a distinguishable
neighbor and any relevant records hidden by the current view. Seed a prior event
when testing that old history survives.

```js
import {assertPersistedEffects} from '@brian-made/ui-browser-checks';

await assertPersistedEffects({
  read: readScheduleFixture,
  target: {id: selectedOrderId, value: expectedSchedule},
  append: [{recordId: selectedOrderId, value: expectedScheduleEvent}],
  submit: async () => {
    await page.keyboard.press('Enter');
    await expect(status).toHaveText('Connection lost. Save status is unknown.');
    await expect(note).toHaveValue(expectedSchedule.note);
  },
  outcome: {
    kind: 'uncertain',
    intermediate: 'committed',
    recover: async () => {
      await page.getByRole('button', {name: 'Check save status'}).click();
      await expect(status).toHaveText('Schedule saved.');
    },
  },
});
await expect(scheduleHistory).toContainText(expectedRenderedEvent);
```

The readback has `records: [{id, value}]` and
`history: [{id, recordId, value}]`. Use actual stable record and event IDs.
Include the contract's meaningful fields in each value, such as actor and
before/after values in history. Describe expected additions by owner and business value. The database provides
new event IDs. The check uses actual IDs to preserve older entries and to prove
the same event survived recovery after a committed write. Read order may vary.
For a fixture with no history yet, return an explicit empty history array.
Use a complete history projection for the relevant fixture, with no truncation
that could hide extra or removed entries.

For an ordinary success, omit `outcome`. For a confirmed rejection, use
`{kind: 'rejected', recover}` and settle the rejection in `submit`. The helper
reads the unchanged record and business history before `recover`. For a
controlled uncertain outcome, use `intermediate: 'committed'` when the response
was lost after the write, or `'unapplied'` when the fixture guarantees the
first attempt did not take effect. The `recover` callback uses the workflow's
approved read-only reconciliation or same-operation retry. Verify a retry's
operation identity separately when that contract applies. Project business
history separately from permitted diagnostic logs and request attempts.

Use direct journey assertions for visible history, draft continuity, error and
focus recovery, and status. Use `assertDraftTransition` for scoped editor
preservation and `assertRecordChoice` for distinguishable selection cues.

## Keyboard focus during a deferred read

Reach the enabled trigger by keyboard. Hold the read in the fixture and supply
the focus destination for the expected response. Repeat with a controlled read
failure and its intended recovery control.

```js
await assertDeferredFocus({
  trigger: openNotes,
  pending: () => loadingNotes.waitFor({timeout: 2000}),
  pendingFocus: notesHeading,
  release: () => releaseNotes(),
  settled: () => noteEditor.waitFor({timeout: 2000}),
  focus: noteEditor,
});
```

Enter is the default activation key. Use `key: 'Space'` for a button activated
with Space. Pending focus defaults to the trigger. Set `pendingFocus` when
opening a loading editor intentionally moves focus to a heading or another
destination. The pending and settled callbacks are bounded observations of the
actual UI. The release callback controls the fixture and tolerates an attempt
that failed to reach the request. Use callbacks that leave focus and scroll
in place.

Use a fresh attempt with `move: {keys: ['Tab'], focus: nextControl}` to verify
that the response preserves the user's focus and scroll after their deliberate
move. The helper inspects native focus and viewport visibility at the current
scroll position. For a settled control that must also be pointer-reachable,
pass `minimum` in CSS pixels. Inspect the rendered focus cue and exercise the
next keyboard action in the journey separately.

## Keyboard focus after a rejected submit

Start with a valid draft and reach the enabled submit control using real
keyboard input. Hold a definitive rejection before running the check.

```js
await assertRejectedSubmitFocus({
  submit: saveButton,
  pending: () => pendingStatus.waitFor(),
  reject: () => releaseRejection(),
  settled: () => rejectionMessage.waitFor(),
});
await page.keyboard.press('Enter');
await savedStatus.waitFor();
```

Use a fresh attempt with `move: {keys: ['Tab'], focus: nextControl}` to
verify the delayed response leaves the user's new focus in place. Pass the
exact Tab and Shift+Tab sequence for that form. For a rejection that requires
correction and has an intentional field-specific focus destination, pass
`correction: invalidField`. A valid user move takes precedence.

The helper activates the focused control with Enter by default. Pass
`key: 'Space'` for a button exercised with Space. Use bounded, read-only
pending and rejection waits that settle the actual UI without focusing or
scrolling it. The release callback must tolerate an attempt that failed to
reach the held request. The check releases the response after activation even
if a pending assertion fails. It observes where focus lands before the test
touches the interface again and detects temporary focus loss on a moved control.

Verify the message, enabled recovery path, visible focus cue and unchanged
scroll position separately. Use `assertInitialReach` where recovery must be
in view and `assertDraftTransition` for draft retention. Read the saved result
and business effect after the actual retry.

## Submit recovery after a lost response

Hold and lose a write response after starting with the enabled submit action
focused through real keyboard input. Pass the recovery action, a locator for
the actual feedback text, and the CSS-pixel minimum for the current device.
Use read-only callbacks to observe pending and settled state.

```js
await assertUncertainSubmitRecovery({
  submit: save,
  pending: () => saving.waitFor(),
  lose: () => releaseWithoutResponse(),
  settled: () => uncertaintyNotice.waitFor(),
  check: checkResult,
  feedback: uncertaintyNotice,
  minimum: 44,
});
await page.keyboard.press('Enter');
await confirmation.waitFor();
```

The check observes native focus on the enabled recovery action, samples its
hit area in the current visual viewport, and checks that the feedback text
fits without clipping or sampled obstruction. With
`move: {keys: ['Tab'], focus: nextControl}`, it preserves the user's newer
focus and scroll instead of requiring the recovery block in their viewport.

Use `assertSubmitRecoveryReach({action, feedback, minimum})` as a standalone
checkpoint for an already settled rejection, lost response, or recoverable
reconciliation failure. It returns the measured viewport and action rectangle.
Call before any locator click, focus, or scroll and exercise the real recovery
action afterward. Compare authoritative readback and history with
`assertPersistedEffects` where supported. Inspect the visible focus cue and
message clarity in rendered evidence.

## Touch reach and activation

Use `assertTouchReach` before scrolling a settled control into view. The
default minimum is 44 CSS px. For a compact checkbox, pass its associated
native label as `surface`. The returned `hit` is a sampled region in visual
viewport coordinates at normal scale. Use real input to verify the result.

```js
const flag = page.getByRole('checkbox', {name: 'Full detail'});
const {hit} = await assertTouchReach(flag, {surface: page.locator('label').filter({has: flag})});
await page.touchscreen.tap(hit.x + hit.width / 2, hit.y + hit.height / 2);
```

Test edge taps and drag endpoints on touch laptops and phones. Check keyboard
reach separately. Use `assertInitialReach` when the whole control must be visible.

## Saved defaults

Call `assertSavedDefaults` after creating a dependent record from a saved
source. Supply the intended `source` with its stable `id`, named fields in
`value` and optional `version`. Read the persisted source through `readSource`
and the consumer's `sourceId` and `value` independently through `readConsumer`.
Use `override` only for fields deliberately edited on that consumer. Delay the
directory refresh during the interaction. Pass the intended `consumerId` from
the submitted command or known fixture and return its actual persisted `id`.
When older rows must stay unchanged, provide `unchanged.expected` with their
original `{id, value}` pairs and `unchanged.read` to fetch them after the write.
The comparison accepts reordering and rejects missing, duplicate or altered
records. Without those inputs, check identity and history separately.

## Disclosure motion

Start with a collapsed, mounted panel in normal document flow. Run
`checkDisclosureMotion(trigger, panel, {indicator, content})` with the moving
icon and the inner content locator. Use a null indicator for a static label.
Repeat with reduced motion enabled. The check exercises keyboard focus,
intermediate geometry and reversal. Separately confirm touch operation,
print visibility and variable content on the actual screen.

An expanded child or pseudo-element can contribute a hit area when the
control receives the actual events. Inspect the visible affordance separately.
A transparent native range under a distinct painted track needs a separate
check of both the visible track and its mapping to the real receiver. Record
those measurements and the result of edge taps. A sampled area cannot prove
activation or that a handler accepts the input.

The motion probe inspects ordinary rectangular clipping, inset clips, visible
content and indicator geometry. A scrollable panel can be valid. Confirm that
users can scroll to the last line and operate the last control. Inspect
visual occlusion, unusual masks, generated content and perceived motion
separately. Test actual Tab traversal and input in both settled states.

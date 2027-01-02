# Frontend styling

Match the authenticated Use Brian v1 workspace. Keep the cyan mascot, compact top bar and one collapsible 224px desktop sidebar. Show the same navigation in a single mobile drawer. Use a single header row for the active workspace’s 28px icon, name, dropdown and collapse control. Keep the Brian brand on sign-in, the mascot in Chat and the account and theme controls in the footer. Preserve visible workspace identity and the active view. Use short headings, neutral actions, full neutral card borders and compact rows. Give the primary action a clear position. Keep identifiers and status legible at narrow widths.

## Implementing a change

- Start with `frontend/src/components/`, `src/styles/theme.css` and `src/styles/index.css`. Use the shared modal, icons and semantic variables. Place palette definitions in the theme layer. Dynamic themes use the validated seed and v1 builder in `src/features/themes/`.
- The blue brand token is `--primary`. The neutral hover surface is `--accent`. Keep the system and CJK font stack, the 12px base radius on the 14px root and the named radius scale. Keep the default muted text dark enough on light tab counts.
- Use visible neutral inset feedback or a surface change for keyboard focus. Preserve high-contrast system outlines in forced colors. Avoid outer glows and decorative card-edge stripes.
- Aim for 32px desktop actions and 44px touch controls. Keep a label and accessible name. Verify focus, Escape, Tab, interrupted edits, disabled and error states. Respect reduced motion.
- Use the v1 identity popover for workspace switching, settings and creation. Use `Picker` for tool and form choices. It wraps shadcn Select. Set its label, and provide a name for form submission. Put English labels, help text and accessible names in `src/messages.ts`. Keep protocol identifiers and API payload keys separate from display strings.

## Components

`frontend/components.json` selects shadcn/ui Base Nova. The source lives in `src/components/ui/`. Button and Select come from the v1 web app. Popover, the landmark generator and the avatar patterns come from v1 chat-ui. Input, Textarea, Label, Checkbox, Dialog and Collapsible follow the [shadcn registry](https://ui.shadcn.com/r/styles/base-nova/dialog.json). They use the existing semantic CSS for light, dark and workspace palettes. Textarea uses React Textarea Autosize and Label uses Radix. Preserve the Base UI focus handling, portal behavior and form integration when updating components. Check collapsed follow-up fields after editing a workflow.

## Lint scope

The four private `@brian-made` packages in `frontend/quality/packages` are portable snapshots from `brian-erp-core` at `e3ec300cc0658118f27f77152d792c4035208c78`. npm uses matching local workspace versions. The Use Brian Stylelint preset maps the generic brand reference to the v1 token names and radius above. The recommended ESLint preset covers scripts and JSX. The v2 adapter adds static HTML in TypeScript, template fragments, literal inline styles and direct style color assignments. It cannot evaluate arbitrary runtime HTML or computed colors. The browser suite checks the resulting DOM for selected journeys.

The 342 inherited findings have been resolved and `quality/baseline.json` is empty. `npm run lint` fails on new findings, including warnings. Inherited findings are matched by file, rule, exact excerpt digest and count. Run `npm run lint:strict` to see every finding, including pre-existing ones. Only remove resolved entries from `quality/baseline.json` after review. A moved or edited violation needs attention. Do not regenerate the baseline to absorb a new violation.

## Evidence

Use the [project setup profile](../development/project-setup.md) for commands. Verify populated and empty views, keyboard and touch, light and dark modes, custom palettes, and the 1366, 1440, 390 and 320px layouts. The synthetic suite exercises chat commands, audience-specific drafts, plugin filtering, theme selection, sidebar collapse, the phone drawer, the combined workflow and sequence list, workflow history, rerun payloads, nested field mapping, follow-up routing, unsaved Office drafts, workspace switching, workspace search, icon changes, read-only workspace settings, profile edits and avatar upload and removal. It records incomplete axe checks separately for review. Add journeys for other affected states. Capture real data only when authorized and keep it out of source control.

## Contrast and keyboard review

The browser suite retains raw axe results in `checks.json`. The four original contrast reviews cover the Lagoon sidebar at 1366 and 1440px and the dark theme dialog at 390 and 320px.

- On both desktop widths axe cannot resolve the v1 sidebar gradient on the Workflows, Chat and Execution history screens. `quality/contrast.mjs` checks the rendered background across each text rectangle, including the active row, with only glyphs hidden for the sampling screenshot. It compares the lowest WCAG ratio with 4.5. The minimum was 5.33 for Automation.
- On both phone widths the dimmed drawer is inert while the dialog is open. Axe no longer flags the obscured text. The same pixel check on enabled dialog text measured a minimum of 4.58 for Light and System.
- At each width axe asks for review of two hidden Base UI focus guards. The browser test checks that Shift+Tab from Close lands on Pick colors, Tab wraps back to Close, and Escape returns focus to the opener. The guards redirect focus without leaving a hidden tab stop.

These measurements cover the synthetic states and palette above. Recheck other custom palettes and roles when changing their rendering.

### Workspace and profile review

Self-review of 68 synthetic states across the four widths found no blocking issues.
The original sidebar screenshots are in `quality/results/2026-12-31T07-32-55.203Z`
and the updated captures in `quality/results/2026-12-31T07-39-55.298Z` locally.
The new menu keeps long names visible on a 320px phone by wrapping search results.
The 30 incomplete axe contrast checks include desktop gradients and content behind
popovers. The browser suite samples the visible foreground surfaces separately.
The lowest measured contrast on the identity screens was 5.32 to 1.
The 28 incomplete focus checks concern Base UI portals and focus guards. The suite
exercises Tab and Shift+Tab within the switcher, Escape back to the trigger,
and focus wrapping on the workspace and profile forms. These are keyboard and
emulated touch checks. A physical device and screen reader were not tested.

### Workspace user and team review

Self-review of `quality/results/2026-12-31T07-49-15.808Z` covered 84 states.
The setup dialog identifies the selected workspace. The team editor lets an
administrator select several local users, and the roster shows the new team.
Compared with `2026-12-31T07-46-55.769Z`, the unchecked boxes have a visible
border and the Base UI form input no longer creates a second hit target.
The suite verified keyboard and touch selection, switching with a different
token and signing back in after reload. All 33 incomplete contrast reports
have pixel samples. The minimum for the new member and team screens was
4.63 to 1. The 44 focus reports include Base UI portal guards. Keyboard tests
cover the main journeys, without screen-reader or physical-device testing.

### Projects, tasks and CRM review

Self-review compared the original plugin catalog in
`quality/results/2026-12-31T08-31-39.644Z` with the new catalog and record
forms in `quality/results/2026-12-31T08-38-30.122Z`. The 104 synthetic
states cover four widths, category search and selection, installing both
plugins, linking a task to a project, editing a deal stage and uninstalling.
The 320px deal form now stacks the date field and keeps Save in view.
The 37 incomplete contrast checks have rendered pixel samples. The lowest
sample in the new checks was 5.33 to 1 on the desktop sidebar. The other
52 incomplete checks concern focus handling in Base UI portals and dialogs.
Keyboard and emulated touch tests passed. Screen readers, physical devices
and the complete range of custom palettes were not tested.

### Workflow authoring review

Self-review compared the Workflows screen at all four widths in
`quality/results/2026-12-31T08-38-30.122Z` and
`quality/results/2026-12-31T08-44-07.097Z`. The editor test uses synthetic
model output, changes the proposed name and Agent instructions, then
verifies that only the reviewed workflow is submitted. The 108 states
passed. All 37 incomplete contrast checks have pixel samples. The new
dialog measured at least 5.9 to 1. The remaining 56 incomplete checks
concern focus handling, including Base UI focus guards. Keyboard and
emulated touch were exercised without a physical device or screen reader.

### Planner tool selection review

Self-review compared the workflow editor at 320, 390, 1366 and 1440px in
`quality/results/2026-12-31T09-07-50.660Z` and `2026-12-31T09-14-27.206Z`.
The fixed workflow captures were identical. All 116 synthetic states passed.
The first run with tool selection found two extra Select input targets.
The editor now keeps only the visible triggers interactive. Scrolled text
initially sampled the dimmed workspace beyond the dialog. Sampling now clips
to visible scroll areas, with checks at both the goal and the tool list.
All 740 previous contrast samples were unchanged. The new states measured
at least 5.9 to 1. Axe marked 45 contrast and 64 focus checks incomplete
across the suite. The planner checks cover the five filtered provider labels,
Tab and Shift+Tab wrapping, keyboard and emulated touch selection, search,
saving and reopening. Physical devices and screen readers were not tested.

### Agent permissions and branching review

Self-review covered the workflow form at 320, 390, 1366 and 1440px.
The original workflow controls are in `quality/results/2026-12-31T09-25-34.185Z`.
The first Agent tool list in `2026-12-31T09-38-42.838Z` had overlapping
touch controls when unfiltered. The final `2026-12-31T09-41-35.840Z` run
checks each row for overlap, filters and selects a tool, edits Agent Instruction
and verifies both saved values. A separate Agent starts without tool access.
The suite also verifies branches, loop item mappings and keyboard navigation
from a workflow step to its editor. All 132 synthetic states passed.
The 57 incomplete axe contrast checks have pixel samples. The new states
measured at least 5.16 to 1. The 80 incomplete focus checks include portal
guards. The review covered selected full-size renders and keyboard and
emulated touch journeys. It did not cover every focus path, a physical device
or a screen reader.

### Outpost models review

Self-review used the workspace menu and dialog pattern. The baseline was
`quality/results/2026-12-31T09-41-35.840Z`. The mobile test initially tried
to reopen an already open drawer. The final run in
`quality/results/2026-12-31T09-48-30.782Z` passed 144 states at four widths,
including simulated browser sign-in, cancellation, device handoff, model
selection and disconnect. All 63 incomplete axe contrast reports have
rendered samples. The lowest new sample was 5.32 to 1. There were 92
incomplete focus reports including portal guards. Selected screenshots,
keyboard and emulated touch were reviewed. Physical devices, screen readers
and a live external authorization page were not tested.

### Single-user Outpost review

The local owner can open Outpost models, start browser sign-in and cancel
before creating a member. Self-review compared the administrator dialog in
`quality/results/2026-12-31T09-48-30.782Z` with the local owner journey in
`quality/results/2026-12-31T09-53-28.223Z`. The suite passed 148 states
at four widths. The new dialog measured at least 5.9 to 1. The 65 incomplete
contrast checks have pixel samples. The other 96 incomplete checks concern
focus handling. This covers simulated authorization, keyboard and emulated
touch. Live sign-in, physical devices and screen readers were not tested.

### Chrome pairing review

Compared the 156-state baseline in `quality/results/2027-01-01T22-35-58.041Z`
with `quality/results/2027-01-01T22-46-51.256Z`. All 164 synthetic
states passed across four widths. The Browser card opens the existing
dialog pattern for connection, manual pairing and disconnect. The new
dialog samples reached at least 5.32 to 1. The run retained 81 incomplete
axe contrast checks with rendered samples and 108 incomplete focus checks.
Self-review covered selected desktop and mobile captures and emulated
interaction. Physical devices and screen readers remain untested.

### Feature directory refactor

The first pre-change run timed out on Toggle sidebar. The unchanged retry
in `quality/results/2027-01-01T22-53-44.215Z` and the refactored run in
`quality/results/2027-01-01T22-57-28.894Z` both passed 164 states at four
widths. The compiled stylesheet hash and full check reports matched.
Both reports retain 81 incomplete contrast checks and 108 incomplete
focus checks. No checks were suppressed.

Self-review compared all 168 matching screenshot files. 143 were identical.
The remaining 25 had the same dimensions. Differences included the generated
workspace icon and the background of the Themes button in the dimmed drawer.
The suite exercised keyboard and emulated touch. Physical devices and
screen readers were outside this review.

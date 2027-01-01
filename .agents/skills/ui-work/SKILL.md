---
name: ui-work
description: Implement a Use Brian v2 styling or layout change and verify its rendered effect.
---

Read [project setup](../../../docs/development/project-setup.md) and [frontend styling](../../../docs/frontend/styling.md). Run frontend commands in `frontend/`.

Identify the screen, role, state, viewport and interaction that should improve. Write an observable acceptance criterion. Capture the original build with `npm run test:ui` and retain the results directory. Extend the synthetic journey before editing when the state is missing. For a new surface, name the nearest v1 pattern.

Trace the HTML templates, shared CSS, token generation and every consumer of a changed rule. Limit the diff to the request. Reuse existing helpers, protect keyboard focus and preserve draft, permission and workspace behavior.

Run `npm run check` and rebuild with `npm run test:ui`. Compare full-size before and after captures at matching widths, data, theme and scroll position. Check the changed control with keyboard and touch. Reproduce each reported failure on the same fixture before fixing it. Preserve the original baseline across corrections. Hand off the request and evidence to a separate reviewer when authorized. Label self-review and untested states explicitly.

---
name: ui-debug
description: Reproduce a Use Brian v2 styling, overflow, accessibility or interaction regression.
---

Read [project setup](../../../docs/development/project-setup.md) and [frontend styling](../../../docs/frontend/styling.md). Run frontend commands in `frontend/`.

Start from the failing viewport, role and theme. Use the built assets with synthetic data. Capture the failing assertion, screenshot and target bounds before scrolling or clicking. Check the computed token, cascade, clipping ancestor, focus state and hit target. Compare the same element in the nearest working state.

Make one small change in the owning template or CSS rule. Test the original reproduction first, then related states and unaffected consumers. Keep the failing fixture as a regression case. Avoid editing permissions, workflow data or the lint baseline as a shortcut.

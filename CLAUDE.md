# Use Brian v2

These instructions cover frontend styling. The project uses Vite and TypeScript with a Go API. Preserve workspace isolation, plugin access, permissions, drafts, history, reruns and data contracts during styling changes.

Read [the setup profile](docs/development/project-setup.md) and [the styling contract](docs/frontend/styling.md). Use Brian v1 at ea04dcc83843ce7e44c70aee99cc1c62345c5a26 is the product reference. The frontend harness adapts Brian Made at e3ec300cc0658118f27f77152d792c4035208c78.

Use the matching local skill for the work at hand.

- Use `ui-work` for layout, component and theme changes.
- Use `ui-debug` to reproduce styling failures.
- Use `ui-review` for a read-only review of matching renders.
- Use `tune-styling` to prepare or analyze instruction experiments.

Run `npm run check` from `frontend/` and `npm run test:ui` after a visual change. Keep checks, baselines and test data independent of the implementation. Record existing failures, manual review gaps and any missing evidence. Never suppress a finding to pass a gate. Keep both client instruction files and their matching skills identical.

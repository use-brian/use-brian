---
name: tune-styling
description: Plan, run when explicitly authorized, or analyze a paired experiment on frontend styling instructions.
---

Read [project setup](../../../docs/development/project-setup.md) and [frontend styling](../../../docs/frontend/styling.md). Run frontend commands in `frontend/`.

Read `frontend/quality/benchmark/README.md`. Default to planning. Freeze the current tree, task prompts, controls and rubric with `npm run harness:plan`. Preserve all mandatory instructions. Only the additive candidate text changes.

For analysis, use existing first submissions and `npm run harness:score`. For a model run, establish model versions, budget, projected calls, pricing and approval before any calls. Use fresh equivalent environments, blind reviews and the frozen gates. Avoid executing untrusted submissions on the host. Keep raw outputs and diagnostics private. Compare the incumbent and candidate on held-out tasks before recommending a change. Report uncertainty, cost and evidence, and leave unconfirmed changes provisional.

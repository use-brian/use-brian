# Styling instruction benchmark

The [plan](plan.json) fixes the prompts, additive variants, allowed files relative to the frontend, rubric and objective. The [original manifest](original.sha256) records the uncommitted frontend before the lint adoption. The starting build passed. The first static scan found 371 findings, including 8 literal paint declarations, one outer focus rule and 20 radius warnings. For example, the original `src/style.css` line 104 triggered `brian-ui/no-focus-ring`. The starting browser run reported light theme contrast failures and undersized controls.

## Prepare

In `frontend/` run `npm run harness:plan`. This creates a unique private results directory with a frozen source tree, hashes, exact plan and randomized trial IDs. Use the same snapshot for every block and for confirmation. Keep the manifest, grading code and hidden tests outside builder access. Provide the same mandatory instructions, skills and frontend source to each builder. Append only the variant text to its context. The empty control includes the adopted project instructions.

There are six development submissions and six independent reviews per model pair. A later confirmation needs two submissions and two reviews. No calls are launched by these scripts. Record the model IDs, projected usage, prices and budget before authorizing any run. Without prices, cost estimates remain unknown.

## Run in isolation

1. Use the frozen environment and a fresh credential-free sandbox per trial. Preinstall both lockfiles and Chromium in the trusted image. Verify its immutable inputs against the manifest. Keep network access off and reserve the held-out task. Preserve the first response without fixes. Retain the raw patch in `<id>/first.patch`. Record a missing response as a failure with an explicit missing-delivery marker.
2. Check paths, file types, suppressions, tests and required artifacts before applying a patch. Reject symlinks, escaping paths and checks changed by the submission. Use trusted test files. Run the listed gates on the actual trial tree inside the sandbox. Store output in `diagnostics.txt` and retain matching screenshot directories. Never execute a submitted patch on the host.
3. Give a fresh fixed reviewer the anonymized prompt, source and paired renders without check results. Award one point per observable rubric item. Record deductions with evidence in `review.md` and label source-only judgments. Store usage and verdicts in `trial.json` next to the first patch. Record unresolved infrastructure errors separately and withhold rankings until resolved.

Example ledger shape with illustrative token counts and unavailable prices

```json
{
  "id": "replace-with-trial-id",
  "infrastructureError": false,
  "gates": [true, true, true, true],
  "grade": [5, 4, 5, 5],
  "evidence": "The focus indicator was obscured in the 320px render.",
  "builder": {"model":"builder-id","input":500,"cache":100,"output":200,"total":700,"usd":null,"rates":null},
  "reviewer": {"model":"reviewer-id","input":300,"cache":0,"output":100,"total":400,"usd":null,"rates":null}
}
```

Use provider totals. Input includes cache. Output includes billed reasoning. When available supply observed USD and a `rates` object with `input`, `cache` and `output` in USD per million tokens. The scorer computes normalized and cold prices at 80% and 0% input cache. It reports mean tokens and costs per submission, plus total spend per clean submission, split between builder, reviewer and combined usage.

## Replay and confirm

Run `npm run harness:score -- quality/results/plan-<id>`. Scores are 2.5 times quality plus 50 for a complete hard pass. The scorer rejects missing and duplicate IDs. Review the score distribution, first-pass fraction, cost and representative failure evidence before proposing any instruction change. Keep the control if no variant qualifies. Select by the frozen objective and compare the provisional finalist against control with `npm run harness:plan -- hint` or `npm run harness:plan -- reminder` on the unchanged tree. Compare manifest hashes before launch. Do not report confirmation or install a winner without supporting evidence.

# Workflow authoring evaluation

This is a development experiment, isolated from saved user workflows. It tests
the workflow builder, including its instructions for generating Agent steps.
Model weights stay fixed throughout. The repository includes the test
harness and synthetic scenarios. Campaign databases, exported results and
the local report stay outside version control. Follow-up campaigns and
optional replay tests require the corresponding local records.

## Initial campaign design

Each of 50 rounds has ten live drafts. Each panel contains two easy, three
medium, three complicated and two super complicated requests. The 100 distinct
requests in [scenarios.csv](scenarios.csv) include shorthand, alternate
vocabulary, multiple triggers and all 15 nonempty installation combinations.
Only the request and the workspace's eligible tool descriptions go to the
builder. The expected results, branch fixtures and scores are private to the
evaluation.

- Rounds 1 and 2 compare the initial prompt with a shared field catalog and
  safe defaults on the same inputs. This is a joint change, so a score
  difference cannot be attributed to catalog size alone.
- Rounds 3 through 40 use paired rounds on five rotating panels. Compare the
  prior winner with a challenger. Round 4 tests a shorter instruction.
  Later challengers prioritize recent review deductions and failures. A
  reviewed library of instruction changes prevents reviewer prose from
  becoming executable instructions. Each change and its rationale are stored.
- Prefer fewer zeros, then higher mean score. With equal pass counts and
  means within half a point, prefer fewer measured preparation tokens.
- Rounds 41 through 50 alternate the order of the frozen finalist and
  original on five previously unused panels. If the original keeps winning,
  use the challenger with the smallest gap against its paired control, first
  by pass count and then by mean score. These results do not change
  candidate prompts. Compare failures, mean score, cost and per-level
  behavior before applying anything to the product.

A generated definition must pass Brian's builder and validation steps. Valid
drafts run with synthetic events in separate PostgreSQL workspaces, including
empty and nonempty fixtures where applicable. Each run installs the requested
plugins. The harness excludes configured connectors and notifications.
Individual Agent steps use real inference in live runs. A test with more than
six Agent completions is failed by the harness and must be investigated as a
test limit. A provider failure is logged separately and retried, never treated
as a completed draft.

Each preparation, even an invalid one, receives a separate ephemeral Codex
reviewer thread. It receives the request, draft, fixtures and observed results.
It cannot see the candidate version, prior verdicts or system instruction.
The same model is used in both roles. The reviewer grades fulfillment (50),
robustness (30) and efficiency (20). A broken verdict, rejection, execution
error, wrong write count, trigger, missing source or required link forces 0.
A positive score is evidence for the fixtures tested, not a proof for every
possible event or input.

## Evidence and recovery

The opt-in Go test TestWorkflowLab owns the private model and database
interfaces. Ordinary test suites never authorize subscription usage.
The live experiment requires TEST_WORKFLOW_LAB=1, a separate TEST_DATABASE_URL,
an Outpost deployment with a selected subscription model, and an unlimited
test timeout. The worker shares one provider with the preview when
LAB_PREVIEW=1. Never run two API instances against one credential directory.
Use only after approval for the live model workload. The worker starts the
Python standard-library coordinator over private pipes. There is no public
benchmark endpoint.

The coordinator appends to records/campaign.sqlite3, separate from the
temporary PostgreSQL fixtures. Every round configuration, raw response, usage,
latency, runtime trace, reviewer verdict and final score has a unique key.
Restarting reuses saved stages and checks for changes to the model and
reviewer. Malformed reviews remain in the record. After three malformed
attempts, a restart can retry review without rebuilding the proposal. A call interrupted before its response is
committed may need to run again. Preserve this file across restarts. A
completed campaign does not automatically start another.

The read-only report module summarizes partial evidence and audits the
completed campaign before exporting version and trial CSV snapshots.
It checks all 500 trial keys and the frozen comparison order, recomputes the
outcome checks from the stored traces, and reconciles scores, usage and timing
with the original reviewer responses and model records. Its
--export option creates new files and refuses to overwrite existing exports.
Token counts are the app-server's reported totals, including cached input.
Scores of zero have an undefined per-trial tokens-per-point value. The
aggregate divides all preparation tokens, including unsuccessful trials, by
total points. Missing telemetry stays unknown. Runtime and review usage is
separate. Transport failures are recorded separately in the database.

For offline coverage, test_lab.py exercises checkpoint recovery, broken-plan
scoring, panel coverage, comparison logic and reporting. The Go tests
TestLabIsolation and TestLabHybrid use synthetic replies against a temporary
schema. TestPinnedTextBoundary exercises usage accounting against a local
Responses fixture with a fresh, empty Codex home. None of these tests
represents a live workflow score.


## Follow-up comparisons

The workflowlab build of the test worker can run the separate difficulty
comparison after auditing the first campaign. It pins five distinct versions
and rotates their order within each industry. All five see identical
requirements and fixtures. Each round contains an equal number of requests
for each of five difficulty levels. At ten drafts per level, each of the 50
rounds contains 50 drafts, for 2,500 total. The 500 unique requests are
repeated across the five versions. The worker checks that the comparison
model matches the original and refuses to mix changed settings on resume.

The isolated worker starts up to five concurrent ephemeral threads through a
single serialized Outpost account manager. Each turn has its own input,
instructions, result and usage. The worker stores completed responses before
requesting the next stage. It retains the original scoring, separate reviewer
and failure checks. The campaign also checks requested field values and
required actions. Independent results are recorded for each difficulty.

## Acceptance criterion

The release target is strictly more than 95% successful drafts for a version.
On a 500-request panel this takes 476 successes. Each failed draft counts once,
including invalid drafts that could not execute. One failed fixture or broken
review is enough to fail the whole draft. The same rule applies separately to
each difficulty, where 96 of 100 are needed to exceed 95%. Report the aggregate,
each level and the combined experiment, including unsuccessful alternatives.
The mean quality score is a separate measure. The acceptance report waits for
the full audit before marking a version as meeting the target or exporting a CSV.
The partial view provides counts only, without certifying a winner. Compare
versions by number passed, then mean quality, then mean preparation tokens.

### External MCP evaluation

Dispatch Sandbox is a standalone, stateless loopback MCP service. The demo
process under backend/cmd/dispatch-demo binds a free IPv4 loopback port.
BRIAN_DISPATCH_DEMO_URL holds the printed endpoint for the lifetime of that
process. Only a local HTTP address on 127.0.0.1 with path /mcp is accepted.
An administrator can install or remove Dispatch Sandbox in Plugins for one
workspace. If the service is no longer configured, an installed connector
appears disconnected and remains removable. The simulator returns synthetic
jobs and echoes the declared inputs with a receipt. It has no delivery or
storage integration. An example dispatchId is demo-open or demo-closed.

The external comparison retains the strongest version from the difficulty
comparison and tests four prompt revisions on identical panels. All five
use the same stricter runtime instructions for structured Agent outputs.
All fixtures run through installed workspace tools and the MCP SDK, using
a separate database schema from the preview. A fixture verifies receipts
for actual Dispatch calls, including individual items in a loop. Empty lists
can correctly result in no writes. Tests also check that removing the plugin
revokes access from a previously bound action.

### Matched qualification

The follow-up tests a single instruction in two suites of 50 rounds, with
ten requests per round and two per difficulty. The full set of 500 built-in
requests and 500 Dispatch requests are reused from the completed experiments.
This is a regression comparison on known scenarios. No test inputs, expected
outputs or scenario identifiers go to the drafting model. The reviewer gets
the Dispatch output descriptions in addition to its former context. Scores
remain zero on any broken path. The qualification report shows both suite
rates, their combination, and the individual difficulty breakdowns. Further
iterations must use their own persistent records.

## MCP builder qualification

The opt-in workflowlab campaign names mcp1, mcp2 and subsequent numbers
identify separate runs of the production builder. Each uses 50 rounds of 10
built-in requests followed by 50 rounds of 10 external requests, reusing
the original frozen cases and scoring criteria for direct comparison. The
instruction comes from the embedded backend source. The worker rejects a
mismatch with the recorded system prompt. Use a fresh campaign number after
changing it. Earlier JSON-based runs are historical comparisons only.

Each preparation records the model's decision batches, actual MCP receipts,
compiled draft and usage for every model turn. A corrected draft counts once
and includes the cost of all attempts. Only a validated definition can run.
The audit checks tool discovery, the step list reconstructed from successful
calls, the validation receipt and consistency of the reviewed definition.
Each suite requires at least 476 passing drafts out of 500. A zero in either
fixture fails that draft. The same inputs recur across versions, so this
measures performance on the fixed benchmark, not on unseen requests.

## Go test adapter

The Go integration tests live in [backend/server](../../backend/server/).
From `backend/`, select `./server` when running an individual test or
building a test binary. `go test ./...` covers all packages. Live model
campaigns remain opt-in. The adapter resolves fixture paths relative to
the backend module when invoked from the package or module directory.

## Browser evaluation

The browser1 and browser2 scores measure the offline Chromium fixture.
They predate the [paired Chrome extension](../../docs/browser.md) and do
not measure live extension consent, website access or reliability.

The browser campaign checks the completed MCP qualification before scheduling
50 rounds with two requests at each of five levels. The first run uses the
exact instruction and model from mcp2. Each of ten industries has 50 cases.
The same task patterns recur with different phrasing, plugin combinations
and trigger types. Only the scenario requirements and eligible tool catalog
go to the builder. Reviewers receive the browser observation contract and
the same Dispatch simulation facts as mcp2.

The [browser fixtures](browser_cases.py) use a real Chromium instance with
locally rendered synthetic pages. They cover list extraction, link traversal,
tab management, transfers to installed apps, linked records and conditional
writes. Empty lists exercise the other path. The harness checks action
results and destinations. A successful read alone cannot satisfy a request
that requires a write. The [audit](browser_campaign.py) verifies 500 distinct
request strings, panel coverage, per-draft evidence and round totals before
exporting CSVs. Each campaign gets its own persistent SQLite database.

For browser2, the worker appends the browser-specific instruction to the
base instruction and checks the full text against the production Agent.
[replay_links.py](replay_links.py) exports all 50 validated first-link drafts
from the completed panel once. The opt-in Go test TestBrowserReplayNoLinks
uses this export, the workflowlab build tag, TEST_BROWSER_REPLAY=1 and an
isolated TEST_DATABASE_URL. It checks that no subsequent actions execute on
a page with no links. This follow-up is separate from the panel scores.

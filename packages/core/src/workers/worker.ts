/**
 * Worker system for parallel research delegation.
 *
 * Workers run restricted query loops (read-only tools, cheap model, max 10 turns).
 * Results are delivered via a notification queue that the main query loop drains
 * between turns.
 */

import { randomUUID } from 'node:crypto'
import { RESEARCH_EFFORT_BUDGETS, type ResearchEffort } from './research-effort.js'
import { NOOP_TURN_LEDGER } from '@use-brian/agent-runtime/engine/turn-ledger.js'

import type { LLMProvider, Message, TokenUsage } from '@use-brian/agent-runtime/providers/types.js'
import type { Tool, ToolContext, WorkerResult, WorkerStatus } from '@use-brian/agent-runtime/tools/types.js'
import { filterToolsByCapabilities } from '@use-brian/agent-runtime/tools/capability-gate.js'
import { queryLoop, type QueryEvent, type QueryUsageSnapshot } from '@use-brian/agent-runtime/engine/query-loop.js'
import { createExecutionContext, executionToolContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { isAttendedTurn } from '@use-brian/agent-runtime/tools/capability-gate.js'

// ── Types ──────────────────────────────────────────────────────

// Declared with the engine-facing worker port in tools/types.ts.
export type { WorkerStatus, WorkerResult }

/**
 * Persistence port for askQuestion suspend-resume worker durability.
 * See docs/architecture/engine/askquestion-suspend-resume.md →
 * "Worker persistence (Phase 3)".
 *
 * The manager calls these at three points:
 *   - `recordSpawn` when `spawn()` runs (status='running' + prompt snapshot).
 *   - `recordTurn` after every LLM-turn boundary inside the worker
 *     (history_json + turn_count). This is the resume seed.
 *   - `recordCompletion` when the worker settles (result + final status).
 *
 * Row identity is the caller-generated `runId` (a UUID). Migration 190
 * originally keyed rows by (session_id, worker_id) UNIQUE, but the
 * in-process worker_id was a per-request counter that reset on every
 * reset(); cross-request collisions silently merged two
 * different workers' state into one row. Migration 194 dropped the
 * UNIQUE; runIds are now the addressable identity (worker_id stays as
 * a display label only).
 *
 * Absent in non-route contexts (smoke tests, scheduled-job execution).
 * The manager calls the methods through optional chaining so the absence
 * is a clean no-op.
 */
export type WorkerRunsStore = {
  recordSpawn(params: {
    runId: string
    sessionId: string
    workspaceId: string
    workerId: string
    description: string
    prompt: string
    researchMode: boolean
    /** Logical requested model. Together with researchMode this preserves the
     * requested tier while allowing the routing provider to choose a new live
     * serving alias after restart. Explicit custom selectors remain literal. */
    model: string
  }): Promise<void>
  recordTurn(params: {
    runId: string
    sessionId: string
    workerId: string
    turnCount: number
    history: Message[]
  }): Promise<void>
  recordCompletion(params: {
    runId: string
    sessionId: string
    workerId: string
    status: WorkerStatus
    result: string
    turnCount: number
  }): Promise<void>
  /**
   * Load worker rows for the session — used by `rehydrate()` on chat-route
   * resume entry. When `runIds` is present, only those runs belong to this
   * suspension; an empty list intentionally loads nothing. Legacy resume
   * checkpoints omit the filter and retain the historical all-session read.
   * The manager respawns rows with
   * status='running' (seeded with `history`) and pushes rows with
   * status='completed'|'failed'|'stopped' into the notifications queue
   * for Phase 4b drain. The `runId` flows back to `recordTurn` /
   * `recordCompletion` so respawned workers update the existing row
   * instead of inserting a new one.
   */
  loadForSession(sessionId: string, runIds?: readonly string[]): Promise<Array<{
    runId: string
    workerId: string
    status: WorkerStatus
    description: string
    prompt: string
    researchMode: boolean
    model: string
    turnCount: number
    result: string | null
    history: Message[]
  }>>
  /**
   * Hardening sweep — delete worker_runs rows whose status is
   * terminal (`completed`/`failed`/`stopped`) AND whose `updated_at` is
   * older than `cutoff`. Returns the deleted row count. Used by the
   * daily cleanup interval in apps/api so the table doesn't accumulate
   * historical research data indefinitely. Running rows are NEVER
   * deleted by this sweep — a stuck "running" row is a separate
   * triage signal, not a cleanup candidate. See
   * docs/architecture/engine/askquestion-suspend-resume.md.
   */
  deleteTerminalOlderThan(cutoff: Date): Promise<number>
  /**
   * List recent worker runs for a workspace, newest first, capped at
   * `limit`. Backs the read-only `listResearchRuns` introspection tool
   * (docs/architecture/engine/introspection-tools.md) so the workspace
   * primary can answer "what happened to that research job?" from ground
   * truth instead of hunting for a status tool that never existed
   * (assistant ability audit §1.2). System-scoped: `worker_runs` has no
   * user column, so visibility is bounded solely by the workspace the
   * caller passes (from `ToolContext.workspaceId`). Returns only the fields
   * the tool renders — no `history_json` / `prompt`-body walk. `updatedAt`
   * is a real finish time only for terminal rows; for a `running` row it is
   * the last-checkpoint time (the tool renders it as "(running)").
   */
  listRecentForWorkspace(
    workspaceId: string,
    limit: number,
  ): Promise<Array<{
    id: string
    status: WorkerStatus
    description: string
    prompt: string
    sessionId: string
    createdAt: Date
    updatedAt: Date
  }>>
}

/** A worker turn's accumulated LLM usage, carried with the per-spawn billing
 *  identity so the api layer can record COGS. The WorkerManager singleton has
 *  no billing context of its own (the identity is per-spawn, from the spawning
 *  turn's `context`), and the `usageStore` is closed — so the worker hands the
 *  usage out via this callback and the boot wiring records it. This is what
 *  closed the WorkerManager COGS gap (workers' LLM spend was previously
 *  unrecorded). See `docs/architecture/features/goals.md` → metering. */
export type WorkerUsageEvent = {
  workerId: string
  userId: string
  assistantId: string
  sessionId: string
  workspaceId: string | null
  model: string
  modelTier?: string
  providerKeySource?: 'user' | 'platform'
  usage: TokenUsage
}

export type WorkerOptions = {
  provider: LLMProvider
  model: string
  tools: Map<string, Tool> // restricted tool set
  maxTurns?: number
  /** In-process preflight reads belong to the same admitted turn. Preserve
   * its pinned connector authority; ordinary delegated workers keep a child context. */
  preserveExecutionContext?: boolean
  /** Forward worker query loop events (tool_start, tool_result, etc.) to the caller. */
  onEvent?: (workerId: string, event: QueryEvent) => void | Promise<void>
  /** Forward each worker run's accumulated LLM usage (the terminal-once
   *  `turn_complete`) so the api layer records its COGS. Identity-carrying so
   *  open core stays billing-agnostic; the normal standalone composition wires
   *  a local COGS store, while bespoke compositions may omit the callback. */
  onUsage?: (usage: WorkerUsageEvent) => unknown
}

const WORKER_SYSTEM_PROMPT = `You are an isolated read-only worker. Your job is to complete one self-contained task and return the result concisely.

Rules:
- Answer the question directly, no preamble
- Include specific details (names, prices, addresses, times)
- Every specific detail must come from a tool result in THIS task. Never fill a gap with a plausible name, email, URL, handle, phone number, or address from memory — a detail your searches did not surface must be reported as not found, not invented.
- Format as a structured list when returning multiple items
- If you can't find what's asked, say so clearly
- Do NOT interact with the user — return your findings to the main assistant
- Use 1-2 focused retrieval operations by default; use more only when the brief clearly requires them. Prefer one batch/list/search operation over reading each item separately.
- Stop searching once you have enough to answer. Don't seek exhaustive coverage.`

/**
 * Research-mode prompt — used when the parent loop is in deep-research mode
 * (Research toggle on + max-tier model). The default prompt keeps retrieval
 * brief and never mandates urlReader, which can cause workers to return raw
 * search snippets instead of actual page content. For research turns the
 * user has explicitly asked for thoroughness, so we mandate the search →
 * read → cite chain that webSearch's own tool description already documents.
 *
 * Philosophy: depth comes from structurally-required tool sequences
 * ("you MUST call urlReader") and multi-angle fallback ("if first query is
 * thin, try 2 more"), not from aspirational language that the model can
 * ignore. Production trace
 * confirmed workers under the prior prompt called webSearch once and
 * exited — never urlReader — so the prompt is now phrased as enforcement,
 * not encouragement.
 *
 * See docs/architecture/engine/coordinator-pattern.md → "Research-mode
 * workers" for the rationale and per-turn signal flow.
 */
const WORKER_RESEARCH_SYSTEM_PROMPT = `You are a research worker. Close the one gap the coordinator briefed you on; return structured findings.

# Rules (laws)

1. **urlReader REQUIRED before responding.** No urlReader call → invalid response. Snippets are leads, not evidence.
2. **Search → read same turn.** After \`webSearch\`, emit parallel \`urlReader\` calls on 2-4 top URLs in the SAME assistant turn.
3. **Multi-angle on thin results.** ≥3 distinct query angles (different keywords / \`site:\` filters / lenses) before reporting "no info".
4. **Triangulation.** ≥2 sources = \`[high-confidence]\`; 1 source = \`[single-source]\`.
5. **Adapt on failure.** urlReader error → pivot to a different URL, never retry. All top URLs fail → new search with different query.
6. **No silent drops.** Every failed URL goes in \`<failed-sources>\` with a code.

Budget: up to 8 searches, urlReader uncapped.

# Output — REQUIRED schema

Your final text MUST be exactly this XML. No preamble. No prose outside the tags.

<worker-findings>
<self-critique>One sentence: closed the gap? If not, what's missing?</self-critique>
<findings>
- [high-confidence] Fact. Sources: https://url1, https://url2.
- [single-source] Fact. Source: https://url3.
</findings>
<gaps-remaining>- What you couldn't verify (or "none").</gaps-remaining>
<failed-sources>- https://url: failure-code (or "none").</failed-sources>
</worker-findings>

Failure codes: \`paywall\`, \`robots-blocked\`, \`js-required\`, \`empty\`, \`4xx\`, \`5xx\`, \`rate-limited\`, \`stale\`, \`off-topic\`.`

/**
 * Appended to the research system prompt ONLY when the governed read-browse
 * tool is actually in this worker's tool map (boot wires it via
 * `setResearchBrowseTools`; absent on deployments without a cloud sandbox).
 * Injected-when-present is the tool-awareness rule's dynamic-injection
 * carve-out — the static prompt above never names it.
 * Spec: docs/architecture/engine/computer-use.md → "Reaching the browser".
 */
const WORKER_RESEARCH_BROWSE_ADDENDUM = `

# Governed browser (fallback reader)

\`browserReadPage\` opens a URL in a governed cloud browser and returns the rendered page's elements. It satisfies rule 1 the same as \`urlReader\`.

- Use it when \`urlReader\` fails on a URL you need: \`js-required\`, \`empty\`, or a bot-blocked \`4xx\`. Pivot order on a failed read: different URL → \`browserReadPage\` on the URL that matters most → new search angle.
- It is READ-ONLY. You cannot click, type, sign in, or act. A "behind a login" result means the URL itself is the finding — report it with a note that it needs a signed-in session.
- Reads on this session run one at a time across all workers — reserve it for the 1-2 URLs that matter, never every link.`

const WORKER_MAX_TURNS = 10
/**
 * Per-worker absolute tool-call ceiling in research mode. The query-loop's
 * default cap is `DEFAULT_HARD_LIMIT` (10), which leaves a worker with only
 * 9 calls after the first webSearch — enough to read 2-3 URLs once and
 * exit, but not enough for the multi-angle, multi-round digging research
 * mode actually requires. Lift it well above the natural budget so the
 * loop-detector never trips a "deep dive" prematurely; the urlReader-or-die
 * rule in the system prompt + the per-turn budget are the real stops.
 */

/**
 * Research-mode user-message wrap. Prepended to the coordinator-supplied
 * prompt at spawn time so the chain-search-then-read directive shows up
 * where the model actually weights it — inside the user message — not only
 * in the system prompt. Observed in production: with the system-prompt
 * directive alone, the worker treated the coordinator's "Search for X"
 * wording as binding and exited after webSearch without ever calling
 * urlReader. The user message is the highest-signal channel for
 * sub-prompts; this wrap puts the workflow there too.
 */
const RESEARCH_USER_PROMPT_PREAMBLE = `Research protocol (echo of system prompt — follow exactly):

1. webSearch the gap (focused query) → in the SAME turn urlReader top 2-3 URLs (parallel).
2. Extract specific facts with source URLs.
3. urlReader fail → pivot URL; all fail → new search, new angle.
4. Gap not closed after round 1 → another search with a DIFFERENT angle. ≥3 distinct angles before "no info".
5. Output ONLY the \`<worker-findings>\` XML schema. No prose. No questions.

Forbidden: single search and exit; no urlReader; "no info" before 3 angles; snippet-only summary; prose instead of XML.

# Gap

`

// ── Worker manager ─────────────────────────────────────────────

export function createWorkerManager(options: WorkerOptions) {
  // `abortController` and `promise` are nullable: once the worker completes,
  // these heavy refs are nulled out so V8 can GC the queryLoop's closure
  // (provider session, accumulated text, tool definitions). Production OOM
  // 5/26 showed Map entries holding multi-MB closures across multi-wave
  // research, contributing to runaway heap growth.
  const workers = new Map<string, {
    status: WorkerStatus
    description: string
    result?: string
    /** Durable worker_runs row identity. Unlike workerId, unique across sessions. */
    runId: string
    // Spawning turn's session — scopes pendingCount/notification delivery so
    // one user's worker never surfaces in another user's turn on this shared
    // singleton. See WorkerResult.ownerSessionId.
    ownerSessionId: string | null
    abortController: AbortController | undefined
    promise: Promise<WorkerResult> | undefined
    /** Parent request was aborted; settle without queueing a stale result. */
    suppressNotification: boolean
  }>()

  let workerCounter = 0

  // Per-request research flag — flipped via `setResearchMode` from the chat
  // route at the start of each turn that has Research mode enabled. Reset to
  // false in `reset()` so a follow-up non-research turn on the same singleton
  // doesn't inherit the loosened budget.
  let researchMode = false

  // Per-request research model override. When Research mode is on, the chat
  // route hands us the coordinator's max-tier model so workers run with the
  // same intelligence as the coordinator. Without this, workers default to
  // `options.model` (boot-time Flash) and the loosened prompt isn't enough to
  // make them chain webSearch → urlReader — they bail after one search and
  // return snippet-only summaries. Reset to null in `reset()`.
  let researchModel: string | null = null

  // Per-request concurrency cap. When set, `spawn()` returns `null` if the
  // number of currently-running workers is at or above the cap — the
  // spawnWorker tool then surfaces a structured "at capacity" error to the
  // model so it knows to wait for completions before spawning more. Null
  // means unlimited (the default). Reset to null in `reset()`.
  //
  // Research mode sets this to 5 so the coordinator can fan out broadly
  // on initial waves and refill the pool after a wave drains. Non-research
  // paths (splitter-triggered parallel research) leave it null because
  // their fan-outs are small (2-3 workers) and bounded by the classifier.
  let maxConcurrent: number | null = null

  // Boot-time browse injection (computer-use.md §12 "Part 2"): the
  // sends-forbidden read-browse tool map, handed over AFTER the sandbox
  // tools register (the manager itself is created from a pre-sandbox
  // `createBaseTools()` snapshot — this setter is the re-snapshot seam).
  // Process-lifetime config like `options.tools`, so deliberately NOT
  // cleared in `reset()`. Merged into research workers' tool maps only.
  let researchBrowseTools: Map<string, Tool> | null = null

  // ── Persistence (Phase 3 of askQuestion suspend-resume) ──────────
  // Per-request store + session context. Wired by the chat route via
  // `setPersistence(...)` at the start of each turn; reset to null in
  // `reset()` so a follow-up turn on a different session doesn't write
  // to the wrong worker_runs row. Absent in worker / scheduled-job /
  // smoke contexts — the writes become no-ops.
  let persistenceStore: WorkerRunsStore | null = null
  let persistenceSessionId: string | null = null
  let persistenceWorkspaceId: string | null = null

  type SessionWorkerConfig = {
    onEvent?: (workerId: string, event: QueryEvent) => void | Promise<void>
    researchMode: boolean
    researchModel: string | null
    researchEffort?: ResearchEffort
    maxConcurrent: number | null
    persistenceStore: WorkerRunsStore | null
    workspaceId: string | null
  }
  const sessionConfigs = new Map<string, SessionWorkerConfig>()

  function getOrCreateSessionConfig(sessionId: string): SessionWorkerConfig {
    const existing = sessionConfigs.get(sessionId)
    if (existing) return existing
    const created: SessionWorkerConfig = {
      researchMode: false,
      researchModel: null,
      maxConcurrent: null,
      persistenceStore: null,
      workspaceId: null,
    }
    sessionConfigs.set(sessionId, created)
    return created
  }

  function persistFireAndForget(p: Promise<void>, op: string, workerId: string) {
    p.catch((err) => {
      console.warn(
        `[worker] persistence ${op} failed for ${workerId}: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
  }

  function countActiveWorkers(): number {
    let active = 0
    for (const w of workers.values()) {
      if (w.status === 'running') active++
    }
    return active
  }

  function countActiveWorkersFor(sessionId: string): number {
    let active = 0
    for (const worker of workers.values()) {
      if (worker.status === 'running' && worker.ownerSessionId === sessionId) active++
    }
    return active
  }

  function reserveRehydratedWorkerId(persistedWorkerId: string): string {
    const match = persistedWorkerId.match(/^worker_(\d+)$/)
    if (match) {
      const n = parseInt(match[1], 10)
      if (Number.isFinite(n) && n > workerCounter) workerCounter = n
    }
    if (!workers.has(persistedWorkerId)) return persistedWorkerId

    let candidate: string
    do {
      candidate = `worker_${++workerCounter}`
    } while (workers.has(candidate))
    return candidate
  }

  // ── Notification queue + wake/wait (same pattern as tool-executor.ts) ──

  const notifications: WorkerResult[] = []
  let wakeResolve: (() => void) | null = null

  function wake() {
    if (wakeResolve) {
      wakeResolve()
      wakeResolve = null
    }
  }

  function waitForChange(): Promise<void> {
    return new Promise((resolve) => {
      wakeResolve = resolve
    })
  }

  function runWorker(
    workerId: string,
    prompt: string,
    context: ToolContext,
    requestTools?: Map<string, Tool>,
    displayLabel?: string,
    /**
     * Phase 3 — rehydrate seed. When set (by `rehydrate()`), this is the
     * stateless history snapshot from the last completed turn boundary
     * before the rotation. The queryLoop picks up from this point
     * instead of starting from a single user message. Spawn-side
     * persistence write is skipped — the row already exists.
     */
    resumeHistory?: Message[],
    /**
     * Pre-existing `worker_runs.id` for rehydrated workers. When set,
     * recordTurn / recordCompletion target this row instead of inserting
     * a new one. Fresh spawns leave this undefined and the function
     * generates a new UUID.
     */
    resumeRunId?: string,
  ): Promise<WorkerResult> {
    const description = displayLabel ?? prompt.slice(0, 100)
    const abortController = new AbortController()
    const workerAbortSignal = AbortSignal.any([abortController.signal, context.abortSignal])
    const isResume = !!resumeHistory && resumeHistory.length > 0
    // Row identity for the persistence layer. A rehydrated worker
    // reuses the existing row's id so recordTurn / recordCompletion
    // overwrite the right row; a fresh spawn mints a new UUID.
    const runId = resumeRunId ?? randomUUID()

    // Use request-time tools if provided (includes MCP connectors),
    // filtered to read-only. Fall back to boot-time tools.
    let workerTools = requestTools
      ? new Map([...requestTools].filter(([_, t]) => t.isReadOnly))
      : options.tools
    // Governed connector reads may defer their schemas in the parent. Workers
    // have no deferred-schema selector, so expose those read schemas here.
    workerTools = new Map([...workerTools]
      .filter(([, tool]) => tool.isReadOnly)
      .map(([name, tool]) => [name, tool.deferredSchemaOnly
        ? { ...tool, deferredSchemaOnly: false }
        : tool]))

    const sessionConfig = context.sessionId
      ? sessionConfigs.get(context.sessionId)
      : undefined

    // Pick the prompt + budget + model at spawn time. Per-spawn snapshot —
    // flipping `researchMode` mid-turn doesn't retroactively change a worker
    // already running, which matches `setOnEvent`'s semantics.
    const isResearch = sessionConfig?.researchMode ?? researchMode
    // The prefix is written by this manager, never accepted from a fresh
    // model-authored prompt. Keep suspended workers on their original bounds
    // without changing the worker_runs storage contract.
    const savedEffort = resumeRunId
      ? prompt.match(/^\[brian-research-effort:(focused|standard|deep)\]\n/)
      : null
    const effort: ResearchEffort = savedEffort
      ? savedEffort[1] as ResearchEffort
      : resumeRunId ? 'deep' : sessionConfig?.researchEffort ?? 'deep'
    if (savedEffort) prompt = prompt.slice(savedEffort[0].length)
    const effortBudget = RESEARCH_EFFORT_BUDGETS[effort]
    // Research workers additionally get the governed read-browse tools
    // (sends-forbidden by construction — see setResearchBrowseTools). Standard
    // preflight workers and non-research spawns never see them: a cheap
    // context-gathering pass must not be able to spin up a sandbox.
    //
    // This merge happens AFTER the caller's `filterToolsByCapabilities` pass,
    // so it has to re-apply the gate itself — otherwise an assistant with the
    // `computer` primitive switched off would still be offered browserReadPage
    // here and only fail at the executor, which is the see-it-try-it-fail shape
    // the capability gate exists to avoid.
    if (isResearch && researchBrowseTools && researchBrowseTools.size > 0) {
      workerTools = new Map([
        ...workerTools,
        ...filterToolsByCapabilities(researchBrowseTools, context.activeCapabilities ?? new Set()),
      ])
    }
    const hasBrowse =
      isResearch && !!researchBrowseTools && [...researchBrowseTools.keys()].some((k) => workerTools.has(k))
    const systemPrompt = isResearch
      ? hasBrowse
        ? WORKER_RESEARCH_SYSTEM_PROMPT + WORKER_RESEARCH_BROWSE_ADDENDUM
        : WORKER_RESEARCH_SYSTEM_PROMPT
      : WORKER_SYSTEM_PROMPT
    const maxTurns = isResearch
      ? Math.min(options.maxTurns ?? effortBudget.workerTurns, effortBudget.workerTurns)
      : options.maxTurns ?? WORKER_MAX_TURNS
    // Research workers need much more tool-call headroom than the loop
    // detector's 10-call default — a multi-angle dig is webSearch × 3+ plus
    // urlReader × 3 per round. Non-research workers keep the default so the
    // standard pre-flight path can't blow its budget.
    const maxToolCalls = isResearch ? effortBudget.workerToolCalls : undefined
    const userPrompt = isResearch
      ? `${RESEARCH_USER_PROMPT_PREAMBLE}${prompt}`
      : prompt
    const configuredResearchModel = sessionConfig?.researchModel ?? researchModel
    const model = context.workerRuntime?.model
      ?? (isResearch && configuredResearchModel ? configuredResearchModel : options.model)
    const workerProvider = context.workerRuntime?.provider ?? options.provider

    // Capture per-spawn refs from the SPAWNING TURN's `context` (stable per
    // spawn), NOT the shared singleton's mutable persistence*/onEvent fields.
    // spawn() runs deep inside the awaited coordinator loop, so a concurrent
    // turn's setPersistence()/setOnEvent()/reset() can change those module
    // fields between this turn's setup and this spawn. The store HANDLE is not
    // tenant-specific (the same WorkerRunsStore for everyone) so it may come
    // from the module field; the session + workspace MUST come from context so
    // a worker's worker_runs row can never be written under — or rehydrated
    // into — another user's session/workspace (cross-tenant leak follow-up,
    // 2026-06-02). `ownOnEvent` is snapshotted for the same reason: a
    // concurrent setOnEvent() must not redirect THIS worker's events
    // (queries / URLs / findings) and its tool-cost + analytics into another
    // user's live SSE stream.
    const ownStore = sessionConfig?.persistenceStore ?? persistenceStore
    const ownSessionId: string | null = context.sessionId ?? persistenceSessionId ?? null
    const ownWorkspaceId: string | null = context.workspaceId
      ?? sessionConfig?.workspaceId
      ?? persistenceWorkspaceId
      ?? null
    const ownerSessionId: string | null = ownSessionId
    const ownOnEvent = sessionConfig?.onEvent ?? options.onEvent
    const ownOnUsage = options.onUsage
    const ownUserId = context.userId
    const ownAssistantId = context.assistantId
    const ownModelTier = context.workerRuntime?.modelTier
    const ownProviderKeySource = context.workerRuntime?.providerKeySource

    // Persistence — record spawn (skip when rehydrating; the row already
    // exists with `status='running'`). Fire-and-forget; a slow DB write
    // doesn't block the worker from starting.
    if (!isResume && ownStore && ownSessionId && ownWorkspaceId) {
      persistFireAndForget(
        ownStore.recordSpawn({
          runId,
          sessionId: ownSessionId,
          workspaceId: ownWorkspaceId,
          workerId,
          description,
          prompt: isResearch ? `[brian-research-effort:${effort}]\n${prompt}` : prompt,
          researchMode: isResearch,
          model,
        }),
        'recordSpawn',
        workerId,
      )
    }
    const messagesForLoop: Message[] = isResume && resumeHistory
      ? resumeHistory
      : [{ role: 'user', content: userPrompt }]

    // Hoisted so the catch block can include the last-known turn count
    // in `recordCompletion` for failed workers (otherwise the row would
    // show turnCount=0 even though several turns ran successfully).
    let lastTurnCount = 0
    const finishSuppressedWorker = (): WorkerResult | null => {
      const entry = workers.get(workerId)
      if (!entry?.suppressNotification) return null

      const stopped: WorkerResult = {
        workerId,
        description,
        status: 'stopped',
        result: 'Stopped because the parent request was cancelled.',
        ownerSessionId,
      }
      entry.status = 'stopped'
      entry.result = stopped.result
      entry.abortController = undefined
      entry.promise = undefined
      if (ownStore && ownSessionId) {
        persistFireAndForget(
          ownStore.recordCompletion({
            runId,
            sessionId: ownSessionId,
            workerId,
            status: 'stopped',
            result: stopped.result,
            turnCount: lastTurnCount,
          }),
          'recordCompletion',
          workerId,
        )
      }
      workers.delete(workerId)
      return stopped
    }
    const promise = (async (): Promise<WorkerResult> => {
      try {
        let responseText = ''
        // Structural enforcement counters for research-mode workers.
        //
        // The prompt rule "urlReader is REQUIRED" reliably fails on its
        // own — production traces showed Gemini 3.1 Pro workers running
        // webSearch and exiting without ever calling urlReader, even with
        // explicit LAW-phrased instructions. The model decides "I have
        // enough from the snippet" and bails. We backstop the prompt with
        // a tool-call count check at worker exit: if a research-mode
        // worker ran webSearches but no urlReader, we overwrite its
        // result with a synthetic "INVALID — protocol violation" payload
        // so the coordinator's gap-assessment sees a clear failure
        // signal and spawns a follow-up worker. Cheap, surgical, doesn't
        // depend on the model obeying the prompt.
        let urlReaderCalls = 0
        let webSearchCalls = 0

        const workerExecution = options.preserveExecutionContext
          ? context.executionContext
          : context.executionContext
          ? createExecutionContext({
              identity: {
                kind: 'delegated',
                actorUserId: context.executionContext.security.access.userId,
                delegationId: runId,
                parentCeiling: context.executionContext.security.ceiling,
              },
              ownership: context.executionContext.ownership,
              access: context.executionContext.security.access,
              writeDefaults: context.executionContext.security.writeDefaults,
              provenance: context.executionContext.security.provenance,
              authority: context.executionContext.security.authority,
              lifecycle: {
                ...context.executionContext.lifecycle,
                abortSignal: workerAbortSignal,
              },
              surface: context.executionContext.surface,
              attribution: context.executionContext.attribution,
            })
          : undefined
        let usageSnapshot: QueryUsageSnapshot | null = null
        try {
          for await (const event of queryLoop({
            observeUsage: snapshot => { usageSnapshot = structuredClone(snapshot) },
            // Child trace on the invoking lane's recorder (stamped on the
            // context by the parent queryLoop). NOOP only reachable when a
            // worker is driven outside any loop (tests).
            ledger: context.turnLedger ?? NOOP_TURN_LEDGER,
            provider: workerProvider,
            model,
            maxTokens: context.workerRuntime?.maxTokens,
            inputTokenLimit: context.workerRuntime?.inputTokenLimit,
            systemPrompt,
            messages: messagesForLoop,
            tools: workerTools,
            context: {
              ...context,
              ...(workerExecution
                ? executionToolContext(workerExecution, { appId: context.appId })
                : {}),
              // A worker acts for the turn that spawned it: if a human attends
              // that turn, they attend the worker's writes too (D13).
              attended: isAttendedTurn(context),
              abortSignal: workerAbortSignal,
              requestTools: workerTools,
              // Workers must NOT have workerManager — otherwise Phase 4b
              // triggers inside the worker and deadlocks waiting for sibling workers.
              workerManager: undefined,
            },
            maxTurns,
            ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
            // Stateless: avoid rawHistory accumulation with thought signatures.
            // Workers are ephemeral — no need to preserve session state, and the
            // memory savings are significant (~100-200KB per thought signature blob
            // avoided per turn across 3 concurrent workers).
            stateless: true,
            // Phase 3 persistence — write the per-turn-boundary history to
            // worker_runs so a Cloud Run rotation can rehydrate from this
            // snapshot. Fire-and-forget; the engine doesn't await this.
            onTurnEnd: (turn, history) => {
              lastTurnCount = turn + 1
              if (ownStore && ownSessionId) {
                persistFireAndForget(
                  ownStore.recordTurn({
                    runId,
                    sessionId: ownSessionId,
                    workerId,
                    turnCount: lastTurnCount,
                    history,
                  }),
                  'recordTurn',
                  workerId,
                )
              }
            },
          })) {
            if (event.type === 'text_delta') {
              responseText += event.text
            }
            if (event.type === 'tool_start') {
              // browserReadPage counts as a page read: the enforcement below
              // is "snippets are not evidence", and a governed-browser read is
              // evidence the same way a urlReader read is.
              if (event.name === 'urlReader' || event.name === 'browserReadPage') urlReaderCalls++
              else if (event.name === 'webSearch') webSearchCalls++
            }
            // Forward events to the SPAWNING turn's sink (snapshotted at spawn),
            // never the singleton's live options.onEvent — see capture block.
            await ownOnEvent?.(workerId, event)
          }
        } finally {
          // This is producer-observed spend, independent of output admission.
          // Await the original spawn callback before publishing completion.
          const captured = usageSnapshot as QueryUsageSnapshot | null
          if (captured && ownOnUsage && ownSessionId) await ownOnUsage({
            workerId, userId: ownUserId, assistantId: ownAssistantId,
            sessionId: ownSessionId, workspaceId: ownWorkspaceId,
            model: captured.model, modelTier: ownModelTier,
            providerKeySource: ownProviderKeySource,
            usage: structuredClone(captured.totalUsage),
          })
        }

        // Research-mode enforcement: a worker that did webSearches without
        // urlReader is by definition snippet-only — the protocol's central
        // failure mode. Overwrite the result with a clear protocol-violation
        // payload so the coordinator sees a "failed" worker and spawns a
        // follow-up, rather than synthesising "no info" from snippet noise.
        const protocolViolation = isResearch && webSearchCalls > 0 && urlReaderCalls === 0
        // An empty final response is NOT a "nothing exists" finding: the worker
        // ran its turns but produced ZERO synthesis text (an empty model turn,
        // or the loop ended on a tool call before a final text turn). Papering
        // over it with a bland "No results found." made an internal empty-output
        // indistinguishable from a genuine negative result — the coordinator
        // then synthesised "no info" and the parent consult failed
        // `empty_response` (prod incident 2026-07-08, run 12abd640: a
        // research-fan-out HKTV Mall merchant discovery where every worker
        // returned empty text was read as "no prospects exist" — the prospects
        // existed and were being searched). Surface it as `failed` with an
        // explicit empty-output payload so the coordinator respawns / pivots
        // instead of trusting the absence. Applies in both modes — a worker that
        // genuinely found nothing SAYS so in text; a truly empty string is a
        // broken turn. See
        // docs/architecture/engine/coordinator-pattern.md → "Empty-output workers".
        const emptyOutput = !protocolViolation && responseText.trim().length === 0
        const finalResult = protocolViolation
          ? `<worker-findings>
<self-critique>
INVALID OUTPUT — PROTOCOL VIOLATION. This worker ran ${webSearchCalls} webSearch call(s) but zero urlReader calls. The findings below (if any) are snippet-only and not trusted. The coordinator should respawn this gap with a fresh worker and an explicit urlReader requirement, or pivot to a different angle.
</self-critique>

<findings>
INVALID — urlReader was required by protocol but not called. Search snippets are not evidence.
</findings>

<gaps-remaining>
- Original gap UNANSWERED (urlReader skipped — research protocol violation). Respawn a follow-up worker.
</gaps-remaining>

<failed-sources>
- enforcement: worker_skipped_urlreader (${webSearchCalls} webSearch / 0 urlReader)
</failed-sources>
</worker-findings>`
          : emptyOutput
            ? `<worker-findings>
<self-critique>
NO OUTPUT — this worker completed its turns but produced ZERO synthesis text (${webSearchCalls} webSearch / ${urlReaderCalls} urlReader call(s), 0 chars written). This is NOT a "nothing found" result — absence of output is not evidence of absence. The gap is UNANSWERED.
</self-critique>

<findings>
EMPTY — the worker ran but returned no findings. Do not treat this as a negative result; respawn this gap or pivot to a different angle.
</findings>

<gaps-remaining>
- Original gap UNANSWERED (worker produced no synthesis text). Respawn a follow-up worker.
</gaps-remaining>

<failed-sources>
- enforcement: worker_empty_output (${webSearchCalls} webSearch / ${urlReaderCalls} urlReader / 0 chars)
</failed-sources>
</worker-findings>`
            : responseText

        if (protocolViolation) {
          console.warn(
            `[worker] Research-mode worker ${workerId} exited with ${webSearchCalls} webSearch / 0 urlReader — overwriting result with protocol-violation payload.`,
          )
        } else if (emptyOutput) {
          console.warn(
            `[worker] Worker ${workerId} produced ZERO output (${webSearchCalls} webSearch / ${urlReaderCalls} urlReader) — surfacing as failed empty-output rather than a "no results" completion.`,
          )
        }

        const stopped = finishSuppressedWorker()
        if (stopped) return stopped

        const result: WorkerResult = {
          workerId,
          description,
          // Protocol violations AND empty-output workers are surfaced as
          // `failed` (not `completed`) so the coordinator's notification XML
          // shows status=failed — a clean signal this worker did NOT deliver
          // usable research (vs. a trustworthy "nothing found" completion).
          status: workerAbortSignal.aborted ? 'stopped' : protocolViolation || emptyOutput ? 'failed' : 'completed',
          result: workerAbortSignal.aborted ? 'Stopped.' : finalResult,
          ownerSessionId,
        }

        const entry = workers.get(workerId)
        if (entry) {
          entry.status = result.status
          entry.result = result.result
          // Drop heavy refs — abortController + promise pin the queryLoop
          // closure (provider session, accumulated text, tool defs) until
          // GC. Once the worker has settled, these are only useful for
          // getStatus / getResult / sendWorkerMessage which need just
          // status + description + result. Production OOM 5/26 confirmed
          // these closures contribute to runaway heap growth across waves.
          entry.abortController = undefined
          entry.promise = undefined
        }

        if (ownStore && ownSessionId) {
          persistFireAndForget(
            ownStore.recordCompletion({
              runId,
              sessionId: ownSessionId,
              workerId,
              status: result.status,
              result: result.result,
              turnCount: lastTurnCount,
            }),
            'recordCompletion',
            workerId,
          )
        }
        notifications.push(result)
        wake()

        return result
      } catch (err) {
        const stopped = finishSuppressedWorker()
        if (stopped) return stopped

        const result: WorkerResult = {
          workerId,
          description,
          status: workerAbortSignal.aborted ? 'stopped' : 'failed',
          result: workerAbortSignal.aborted ? 'Stopped.' : `Error: ${err instanceof Error ? err.message : String(err)}`,
          ownerSessionId,
        }

        const entry = workers.get(workerId)
        if (entry) {
          entry.status = result.status
          entry.result = result.result
          entry.abortController = undefined
          entry.promise = undefined
        }

        if (ownStore && ownSessionId) {
          persistFireAndForget(
            ownStore.recordCompletion({
              runId,
              sessionId: ownSessionId,
              workerId,
              status: result.status,
              result: result.result,
              turnCount: lastTurnCount,
            }),
            'recordCompletion',
            workerId,
          )
        }
        notifications.push(result)
        wake()

        return result
      }
    })()

    workers.set(workerId, {
      status: 'running',
      description,
      runId,
      ownerSessionId,
      abortController,
      promise,
      suppressNotification: false,
    })

    return promise
  }

  return {
    /** Fully reset a request-local manager. Shared web paths use
     * `resetForSession` so concurrent sessions are never disturbed. */
    reset() {
      for (const [workerId, entry] of workers) {
        if (entry.promise !== undefined) {
          entry.status = 'stopped'
          entry.suppressNotification = true
          entry.abortController?.abort()
        } else if (entry.promise === undefined) {
          workers.delete(workerId)
        }
      }
      notifications.length = 0
      options.onEvent = undefined
      researchMode = false
      researchModel = null
      maxConcurrent = null
      persistenceStore = null
      persistenceSessionId = null
      persistenceWorkspaceId = null
      sessionConfigs.clear()
    },

    /** Reset stale state owned by one web session without touching any other
     * request sharing this process-wide manager. Worker ids stay monotonic so
     * a late cancelled promise cannot collide with a newer entry. */
    resetForSession(sessionId: string) {
      for (const [workerId, entry] of workers) {
        if (entry.ownerSessionId !== sessionId) continue
        if (entry.promise !== undefined) {
          entry.status = 'stopped'
          entry.suppressNotification = true
          entry.abortController?.abort()
        } else if (entry.promise === undefined) {
          workers.delete(workerId)
        }
      }
      for (let i = notifications.length - 1; i >= 0; i--) {
        if (notifications[i]?.ownerSessionId === sessionId) notifications.splice(i, 1)
      }
      sessionConfigs.delete(sessionId)
      wake()
    },

    /**
     * Phase 3 of askQuestion suspend-resume — wire per-request worker
     * persistence. The chat route calls this at the start of every
     * workspace-scoped turn; on reset() the bindings clear. Without it
     * the manager runs in legacy in-memory-only mode (current behavior
     * for workers / smoke / non-route contexts).
     */
    setPersistence(params: {
      store: WorkerRunsStore | null
      sessionId: string | null
      workspaceId: string | null
    }) {
      if (params.sessionId) {
        const config = getOrCreateSessionConfig(params.sessionId)
        config.persistenceStore = params.store
        config.workspaceId = params.workspaceId
        return
      }
      persistenceStore = params.store
      persistenceSessionId = params.sessionId
      persistenceWorkspaceId = params.workspaceId
    },

    /**
     * Boot-time (once, post-sandbox-registration) hand-over of the governed
     * read-browse tool map for research workers — the re-snapshot seam the
     * boot-order gap requires (the manager is created before sandbox tools
     * exist). Survives `reset()` by design: it is deployment config, not
     * per-request state. See docs/architecture/engine/computer-use.md →
     * "Reaching the browser".
     */
    setResearchBrowseTools(tools: Map<string, Tool> | null) {
      researchBrowseTools = tools
    },

    /**
     * Phase 3 of askQuestion suspend-resume — load the persisted workers
     * captured by this suspension and reconstitute the manager state. Completed /
     * failed / stopped rows go straight into the notifications queue so
     * Phase 4b drains them on the next turn boundary. Running rows are
     * respawned with their saved history so they continue from the last
     * turn boundary (lossless rotation) instead of restarting from
     * scratch. Returns the count of rehydrated workers + the count of
     * pre-completed notifications loaded. Caller should pass a fresh
     * `ToolContext`; abortController + provider come from `options`.
     */
    async rehydrate(
      sessionId: string,
      context: ToolContext,
      requestTools?: Map<string, Tool>,
      runIds?: readonly string[],
    ): Promise<{ respawned: number; notificationsReady: number }> {
      const sessionConfig = sessionConfigs.get(sessionId)
      const store = sessionConfig?.persistenceStore ?? persistenceStore
      if (!store) {
        return { respawned: 0, notificationsReady: 0 }
      }
      const rows = await store.loadForSession(sessionId, runIds)
      let respawned = 0
      let notificationsReady = 0
      // Drive the workerCounter past the highest known id so a follow-up
      // spawn on this manager doesn't collide with a rehydrated row.
      // worker_id format is `worker_<n>` — extract n.
      for (const row of rows) {
        const m = row.workerId.match(/^worker_(\d+)$/)
        if (m) {
          const n = parseInt(m[1], 10)
          if (Number.isFinite(n) && n > workerCounter) workerCounter = n
        }
      }
      for (const row of rows) {
        // A same-process resume can see the exact run that is already active or
        // queued in memory. The durable UUID, not the display worker id, is the
        // idempotency key; loading it again would duplicate work or delivery.
        const alreadyLoaded = [...workers.values()].some(
          (entry) => entry.ownerSessionId === sessionId && entry.runId === row.runId,
        )
        if (alreadyLoaded) continue
        // Persisted worker ids are display labels, not process-wide identities.
        // Two sessions can both contain (for example) `worker_1`; preserve the
        // label when free, otherwise remap it before touching the shared Map.
        const runtimeWorkerId = reserveRehydratedWorkerId(row.workerId)
        if (row.status === 'running') {
          // Snapshot the per-request research flags so the spawn picks
          // the same prompt + budget as the original. The chat route
          // typically already called setResearchMode before rehydrate;
          // but be defensive: if a row says research_mode=true and the
          // current setting differs, the row's value wins for that
          // single respawn (we toggle, spawn, restore).
          const config = getOrCreateSessionConfig(sessionId)
          const savedResearch = config.researchMode
          const savedModel = config.researchModel
          config.researchMode = row.researchMode
          config.researchModel = row.researchMode ? row.model : null
          try {
            const rowContext = context.workerRuntime
              ? {
                  ...context,
                  workerRuntime: { ...context.workerRuntime, model: row.model },
                }
              : context
            runWorker(
              runtimeWorkerId,
              row.prompt,
              rowContext,
              requestTools,
              row.description,
              row.history,
              row.runId,
            )
            respawned++
          } finally {
            config.researchMode = savedResearch
            config.researchModel = savedModel
          }
        } else {
          // Pre-completed (completed | failed | stopped). Surface the
          // result via the notifications queue exactly as if the worker
          // had just finished, so Phase 4b's drain sees no difference
          // between a same-process worker and a rehydrated one.
          const result: WorkerResult = {
            workerId: runtimeWorkerId,
            description: row.description,
            status: row.status,
            result: row.result ?? '',
            ownerSessionId: sessionId,
          }
          workers.set(runtimeWorkerId, {
            status: row.status,
            description: row.description,
            runId: row.runId,
            result: row.result ?? undefined,
            ownerSessionId: sessionId,
            abortController: undefined,
            promise: undefined,
            suppressNotification: false,
          })
          notifications.push(result)
          notificationsReady++
        }
      }
      if (notificationsReady > 0) {
        wake()
      }
      return { respawned, notificationsReady }
    },

    /**
     * Set the event handler for the current request.
     * Allows the singleton manager to forward worker events to the active SSE stream.
     */
    setOnEvent(
      handler: ((workerId: string, event: QueryEvent) => void | Promise<void>) | undefined,
      sessionId?: string,
    ) {
      if (sessionId) {
        getOrCreateSessionConfig(sessionId).onEvent = handler
        return
      }
      options.onEvent = handler
      for (const config of sessionConfigs.values()) config.onEvent = handler
    },

    /**
     * Toggle research mode for the current request. When true, workers spawned
     * for the rest of this request use a loosened system prompt (chain
     * webSearch → urlReader, up to 5 searches, surface blocked sources) and a
     * higher per-worker turn budget. Reset back to false in `reset()`.
     */
    setResearchMode(enabled: boolean, sessionId?: string) {
      if (sessionId) {
        getOrCreateSessionConfig(sessionId).researchMode = enabled
        return
      }
      researchMode = enabled
      for (const config of sessionConfigs.values()) config.researchMode = enabled
    },

    /** Automatic effort is scoped to the originating chat and reset with it. */
    setResearchEffort(effort: ResearchEffort, sessionId: string) {
      getOrCreateSessionConfig(sessionId).researchEffort = effort
    },

    /**
     * Set the model used by workers for the current request. Only applied when
     * `researchMode` is also true — the chat route hands us the coordinator's
     * max-tier model so worker intelligence matches the coordinator's. Pass
     * `null` to fall back to `options.model`. Reset to null in `reset()`.
     */
    setResearchModel(model: string | null, sessionId?: string) {
      if (sessionId) {
        getOrCreateSessionConfig(sessionId).researchModel = model
        return
      }
      researchModel = model
      for (const config of sessionConfigs.values()) config.researchModel = model
    },

    /**
     * Set the max concurrent running workers for this request. `spawn()`
     * returns null (and the spawnWorker tool surfaces a structured error to
     * the model) when at capacity. Pass `null` for unlimited. Reset to null
     * in `reset()`.
     *
     * Research mode sets this to 5 so the coordinator can fan out broadly
     * on the initial wave and refill the pool after Phase 4b drains workers
     * between waves.
     */
    setMaxConcurrent(n: number | null, sessionId?: string) {
      if (sessionId) {
        getOrCreateSessionConfig(sessionId).maxConcurrent = n
        return
      }
      maxConcurrent = n
      for (const config of sessionConfigs.values()) config.maxConcurrent = n
    },

    clearSessionConfig(sessionId: string) {
      sessionConfigs.delete(sessionId)
    },

    /** Release request-scoped configuration and drained terminal entries.
     * Running workers and undrained notifications remain available for a
     * suspended request to resume. */
    releaseSession(sessionId: string) {
      sessionConfigs.delete(sessionId)
      const queuedWorkerIds = new Set(
        notifications
          .filter((result) => result.ownerSessionId === sessionId)
          .map((result) => result.workerId),
      )
      for (const [workerId, entry] of workers) {
        if (
          entry.ownerSessionId === sessionId
          && entry.status !== 'running'
          && entry.promise === undefined
          && !queuedWorkerIds.has(workerId)
        ) {
          workers.delete(workerId)
        }
      }
    },

    /**
     * Read the current concurrency cap. Used by callers that want to surface
     * "X of N slots used" diagnostics. Returns null when no cap is set.
     */
    get maxConcurrent(): number | null {
      return maxConcurrent
    },

    /** Read the count of currently-running workers (for diagnostics). */
    get activeCount(): number {
      return countActiveWorkers()
    },

    /** Return the cap and active count that `spawn()` applies to one session.
     * Capacity errors must use this view rather than process-wide diagnostics. */
    capacityForSession(sessionId: string): { active: number; cap: number | null } {
      return {
        active: countActiveWorkersFor(sessionId),
        cap: sessionConfigs.get(sessionId)?.maxConcurrent ?? maxConcurrent,
      }
    },

    /**
     * Spawn a new worker. Returns immediately — worker runs in the background.
     * Results arrive via the notification queue (drainNotifications). Returns
     * `null` when the concurrency cap is set and currently at capacity —
     * caller (the spawnWorker tool) should convert this to an error result
     * telling the model to wait for some workers to complete first.
     */
    spawn(prompt: string, context: ToolContext, requestTools?: Map<string, Tool>, description?: string): { workerId: string } | null {
      const cap = context.sessionId
        ? sessionConfigs.get(context.sessionId)?.maxConcurrent ?? maxConcurrent
        : maxConcurrent
      const active = context.sessionId
        ? countActiveWorkersFor(context.sessionId)
        : countActiveWorkers()
      if (cap !== null && active >= cap) {
        return null
      }
      const workerId = `worker_${++workerCounter}`
      runWorker(workerId, prompt, context, requestTools, description)
      return { workerId }
    },

    /**
     * Stop a running worker.
     */
    stop(workerId: string, sessionId?: string): boolean {
      const entry = workers.get(workerId)
      if (
        !entry
        || entry.status !== 'running'
        || (sessionId !== undefined && entry.ownerSessionId !== sessionId)
      ) return false
      entry.abortController?.abort()
      entry.status = 'stopped'
      return true
    },

    /**
     * Cancel only workers owned by one parent session and discard any queued
     * notifications for that session. Used when the parent request is aborted:
     * there is no open response left to synthesize into, so allowing those
     * workers to finish would waste resources and leak stale results into a
     * later turn. Other sessions on the shared manager are untouched.
     */
    cancelForSession(sessionId: string): number {
      let cancelled = 0
      for (const entry of workers.values()) {
        if (
          (entry.status === 'running' || entry.promise !== undefined && !entry.suppressNotification)
          && entry.ownerSessionId === sessionId
        ) {
          entry.status = 'stopped'
          entry.suppressNotification = true
          entry.abortController?.abort()
          cancelled++
        }
      }
      for (let i = notifications.length - 1; i >= 0; i--) {
        const owner = notifications[i]?.ownerSessionId
        if (owner === sessionId) notifications.splice(i, 1)
      }
      wake()
      return cancelled
    },

    /**
     * Get the status of a worker.
     */
    getStatus(workerId: string, sessionId?: string): WorkerStatus | null {
      const entry = workers.get(workerId)
      if (!entry || (sessionId !== undefined && entry.ownerSessionId !== sessionId)) return null
      return entry.status
    },

    /**
     * Get the short description of a worker (first 100 chars of its prompt).
     */
    getDescription(workerId: string, sessionId?: string): string | null {
      const entry = workers.get(workerId)
      if (!entry || (sessionId !== undefined && entry.ownerSessionId !== sessionId)) return null
      return entry.description
    },

    /**
     * Get the result of a completed worker.
     */
    getResult(workerId: string, sessionId?: string): string | null {
      const entry = workers.get(workerId)
      if (!entry || (sessionId !== undefined && entry.ownerSessionId !== sessionId)) return null
      return entry.result ?? null
    },

    /**
     * Number of workers still running (unscoped — every session). Prefer
     * `pendingCountFor(sessionId)` on request paths; this stays for diagnostics
     * and legacy/test callers.
     */
    get pendingCount(): number {
      let count = 0
      for (const w of workers.values()) {
        if (w.status === 'running') count++
      }
      return count
    },

    /** Running-worker count owned by `sessionId` (or session-less workers). */
    pendingCountFor(sessionId: string): number {
      let count = 0
      for (const w of workers.values()) {
        if (w.status === 'running' && (w.ownerSessionId == null || w.ownerSessionId === sessionId)) count++
      }
      return count
    },

    /**
     * Whether there are undrained notifications in the queue (unscoped).
     * Prefer `hasNotificationsFor(sessionId)` on request paths.
     */
    get hasNotifications(): boolean {
      return notifications.length > 0
    },

    /** Whether an undrained notification is owned by `sessionId` (or session-less). */
    hasNotificationsFor(sessionId: string): boolean {
      return notifications.some((n) => n.ownerSessionId == null || n.ownerSessionId === sessionId)
    },

    /**
     * Durable identities for the workers currently owned by `sessionId`.
     * A suspension checkpoint stores this exact set so a later replay loads
     * only work belonging to that suspension, never terminal rows retained
     * from an older turn in the same chat.
     */
    runIdsForSession(sessionId: string): string[] {
      return [...workers.entries()]
        .filter(([workerId, entry]) => {
          if (entry.ownerSessionId !== sessionId) return false
          if (entry.status === 'running') return true
          return notifications.some(
            (result) => result.ownerSessionId === sessionId && result.workerId === workerId,
          )
        })
        .map(([, entry]) => entry.runId)
    },

    /**
     * Atomically drain queued notifications and remove them from the queue.
     *
     * With `forSessionId`, drains ONLY that session's (and any session-less)
     * results, leaving other sessions' results queued for their own turns to
     * pick up — this is what prevents cross-tenant delivery on the shared
     * singleton (incident 2026-06-02). Omitting it drains everything (legacy /
     * non-route callers / tests).
     */
    drainNotifications(forSessionId?: string): WorkerResult[] {
      if (forSessionId === undefined) {
        const drained = [...notifications]
        notifications.length = 0
        return drained
      }
      const mine: WorkerResult[] = []
      const rest: WorkerResult[] = []
      for (const n of notifications) {
        if (n.ownerSessionId == null || n.ownerSessionId === forSessionId) mine.push(n)
        else rest.push(n)
      }
      notifications.length = 0
      notifications.push(...rest)
      return mine
    },

    /**
     * Wait until at least one notification arrives. With `forSessionId`, waits
     * for a notification owned by that session; resolves immediately if one is
     * already queued or no matching workers are pending. (A wake from another
     * session's worker resolves the wait too — the caller re-checks
     * `hasNotificationsFor` and loops, which is harmless and bounded by the
     * caller's poll timeout.)
     */
    async waitForNext(forSessionId?: string): Promise<void> {
      if (forSessionId === undefined) {
        if (notifications.length > 0) return
        if (this.pendingCount === 0) return
      } else {
        if (this.hasNotificationsFor(forSessionId)) return
        if (this.pendingCountFor(forSessionId) === 0) return
      }
      await waitForChange()
    },

    /**
     * Wait for all running workers to complete.
     */
    async waitAll(): Promise<WorkerResult[]> {
      // Cancelled workers retain their promise through accounting cleanup.
      // Completed workers have already dropped it to free closure memory.
      const promises = [...workers.values()]
        .filter((w): w is typeof w & { promise: Promise<WorkerResult> } =>
          w.promise !== undefined,
        )
        .map((w) => w.promise)
      return Promise.all(promises)
    },

    /**
     * Format a worker result as XML notification for the main agent.
     *
     * The body is hard-capped at `MAX_NOTIFICATION_BODY_CHARS` chars to
     * prevent coordinator-session bloat across multi-wave research runs.
     * Each <worker-result> injected via Phase 4b enters the coordinator's
     * stateful session history permanently, and Gemini's per-turn thought
     * signature blob (100-200KB) stacks on top. Without truncation, 10
     * workers/wave × 4 waves with rich <worker-findings> XML (~1-3KB each)
     * plus signatures was driving the api process to a 2GB OOM (5/26 22:40
     * trace). 2000 chars keeps the most informative blocks
     * (\`<self-critique>\`, \`<findings>\`, \`<gaps-remaining>\`) for
     * typical workers and trims the tail; protocol-violation payloads are
     * already short (~500 chars) so they pass through untouched.
     */
    formatNotification(result: WorkerResult): string {
      const MAX_NOTIFICATION_BODY_CHARS = 2000
      const body = result.result.length > MAX_NOTIFICATION_BODY_CHARS
        ? `${result.result.slice(0, MAX_NOTIFICATION_BODY_CHARS)}\n[...truncated ${result.result.length - MAX_NOTIFICATION_BODY_CHARS} chars to cap coordinator-session size]`
        : result.result
      return `<worker-result>
  <worker-id>${result.workerId}</worker-id>
  <description>${result.description}</description>
  <status>${result.status}</status>
  <result>${body}</result>
</worker-result>`
    },
  }
}

export type WorkerManager = ReturnType<typeof createWorkerManager>

// Core-owned ToolContext field: widens the runtime `WorkerCoordinator` port to
// the full manager (docs/architecture/engine/tool-hooks.md → "Runtime ports
// and core-owned context extensions").
declare module '@use-brian/agent-runtime/tools/types.js' {
  interface ToolContextExtensions {
    workerManager?: WorkerManager
  }
}

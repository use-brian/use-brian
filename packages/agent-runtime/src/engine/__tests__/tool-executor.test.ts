import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, it, expect, vi } from 'vitest'
import { z } from 'zod'
import { createToolExecutor, renderToolResultData } from '../tool-executor.js'
import { createLoopDetector } from '../loop-detector.js'
import { buildTool, TOOL_DISPATCH_REFUSED, type Tool, type ToolContext } from '../../tools/types.js'
import { createExecutionContext } from '../../security/execution-context.js'
import { ContextScopeAccumulator } from '../../security/context-scope.js'
import { EvidenceAccumulator } from '../../security/evidence.js'
import type { ContentBlock } from '../../providers/types.js'
import type { ConfirmationResolver, ToolConfirmationRequest } from '../../mcp/types.js'

const ctx = {
  assistantId: 'a1',
  userId: 'u1',
  sessionId: 's1',
  appId: 'Use Brian',
  channelType: 'web',
  channelId: 'c_1',
  abortSignal: new AbortController().signal,
}

function makeTool(opts: {
  name: string
  fn?: (input: Record<string, unknown>) => Promise<{ data: unknown; isError?: boolean }>
  isConcurrencySafe?: boolean
  isReadOnly?: boolean
  abortSiblingsOnError?: boolean
}): Tool {
  return buildTool({
    name: opts.name,
    description: `Test tool ${opts.name}`,
    inputSchema: z.record(z.unknown()),
    isConcurrencySafe: opts.isConcurrencySafe ?? false,
    isReadOnly: opts.isReadOnly ?? false,
    abortSiblingsOnError: opts.abortSiblingsOnError ?? false,
    async execute(input) {
      return opts.fn ? opts.fn(input) : { data: `${opts.name}:ok` }
    },
  })
}

async function drainResults(executor: ReturnType<typeof createToolExecutor>): Promise<ContentBlock[]> {
  const all: ContentBlock[] = []
  for await (const batch of executor.getRemainingResults()) {
    all.push(...batch.blocks)
  }
  return all
}

describe('[COMP:engine/tool-executor] basic execution', () => {
  it('blocks explicit scope before confirmation and withholds dynamic data before completion observers', async () => {
    const destination = { clearance: 'internal' as const, compartments: [], projectIds: [] }
    const scopeAccumulator = new ContextScopeAccumulator()
    const executionContext = createExecutionContext({
      identity: { kind: 'attended', principal: { kind: 'workspace_member', userId: ctx.userId } },
      ownership: { kind: 'workspace', workspaceId: 'w1' },
      access: { userId: ctx.userId, workspaceId: 'w1', assistantId: ctx.assistantId, assistantKind: 'standard',
        ...destination, mutationCompartments: [], visibilityAssistantIds: [ctx.assistantId] },
      writeDefaults: { compartments: [], projectIds: [] }, destination, lifecycle: { ...ctx },
      authority: { assertCurrent: async () => {}, execute: run => run() },
    })
    const execute = vi.fn(async () => ({ data: 'restricted value', meta: { label: 'restricted metadata' },
      images: [{ mimeType: 'image/png', data: 'restricted image' }], scopeEvidence: { sensitivity: 'confidential' as const } }))
    const resolveConfirmation = vi.fn(async () => false)
    const tool = { ...makeTool({ name: 'lookup', isReadOnly: true, fn: execute }), resolveConfirmation }
    const onToolEnd = vi.fn()
    const executor = createToolExecutor({ tools: new Map([[tool.name, tool]]), onToolEnd,
      context: { ...ctx, executionContext, scopeAccumulator }, loopDetector: createLoopDetector() })
    executor.addTool('first', tool.name, { sensitivity: 'confidential' })
    const refused = await drainResults(executor)
    expect(refused).toEqual([expect.objectContaining({ isError: true, content: expect.stringContaining('did not run') })])
    expect(resolveConfirmation).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    executor.addTool('second', tool.name, {})
    const withheld = await drainResults(executor)
    expect(withheld).toEqual([expect.objectContaining({ isError: true, content: expect.stringContaining('cannot receive') })])
    expect(JSON.stringify([withheld, onToolEnd.mock.calls, scopeAccumulator.evidence])).not.toContain('restricted')
    expect(scopeAccumulator.sensitivity).toBe('public')
  })

  it.each([
    ['sensitivity_exceeds_clearance', { sensitivity: 'confidential' }],
    ['compartment_not_granted', { compartments: ['team:restricted'] }],
    ['project_not_granted', { projectIds: ['restricted'] }],
  ])('rejects %s before resolving confirmation', async (code, input) => {
    const execute = vi.fn(async () => ({ data: 'unexpected execution' }))
    const resolveConfirmation = vi.fn(async () => true)
    const tool = { ...makeTool({ name: 'write', fn: execute }), resolveConfirmation }
    const executor = createToolExecutor({
      tools: new Map([[tool.name, tool]]),
      context: { ...ctx, assistantClearance: 'internal', assistantCompartments: [], assistantProjectIds: [] },
      loopDetector: createLoopDetector(),
    })
    executor.addTool('request', tool.name, input)
    expect(await drainResults(executor)).toEqual([
      expect.objectContaining({ isError: true, content: expect.stringContaining(code) }),
    ])
    expect(resolveConfirmation).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('checks independent actor Department tiers before confirmation and result delivery', async () => {
    const access = {
      userId: ctx.userId, workspaceId: 'w1', assistantId: ctx.assistantId, assistantKind: 'standard' as const,
      clearance: 'public' as const, compartments: null, projectIds: [], mutationCompartments: [],
      visibilityAssistantIds: [ctx.assistantId],
      departmentRead: {
        userId: ctx.userId, workspaceId: 'w1', assistantId: ctx.assistantId, base: 'public' as const,
        departments: { design: 'internal' as const, support: 'public' as const },
        contextDepartment: null, binding: null, cap: null,
      },
    }
    const destination = { clearance: 'confidential' as const, compartments: null, projectIds: null }
    const executionContext = createExecutionContext({
      identity: { kind: 'attended', principal: { kind: 'workspace_member', userId: ctx.userId } },
      ownership: { kind: 'workspace', workspaceId: access.workspaceId }, access,
      writeDefaults: { compartments: [], projectIds: [] }, destination, lifecycle: { ...ctx },
      authority: { assertCurrent: async () => {}, execute: run => run() },
    })
    const execute = vi.fn(async (input: Record<string, unknown>) => input.compartments
      ? { data: 'allowed source', scopeEvidence: { sensitivity: 'internal' as const, compartments: ['team:design'] } }
      : { data: 'restricted body', meta: { label: 'restricted metadata' },
          images: [{ mimeType: 'image/png', data: 'restricted image' }],
          scopeEvidence: { sensitivity: 'internal' as const, compartments: ['team:support'] } })
    const resolveConfirmation = vi.fn(async () => false)
    const onToolEnd = vi.fn()
    const tool = { ...makeTool({ name: 'lookup', isReadOnly: true, fn: execute }), resolveConfirmation }
    const scopeAccumulator = new ContextScopeAccumulator({ sensitivity: 'public', compartments: ['team:support'] })
    const executor = createToolExecutor({
      tools: new Map([[tool.name, tool]]), onToolEnd, loopDetector: createLoopDetector(),
      context: { ...ctx, executionContext, scopeAccumulator },
    })
    executor.addTool('denied', tool.name, { sensitivity: 'internal', compartments: ['team:support'] })
    expect(await drainResults(executor)).toEqual([
      expect.objectContaining({ isError: true, content: expect.stringContaining('did not run') }),
    ])
    expect(resolveConfirmation).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()

    executor.addTool('allowed', tool.name, { sensitivity: 'internal', compartments: ['team:design'] })
    expect(await drainResults(executor)).toEqual([expect.objectContaining({ content: 'allowed source' })])
    executor.addTool('dynamic', tool.name, {})
    expect(await drainResults(executor)).toEqual([
      expect.objectContaining({ isError: true, content: expect.stringContaining('cannot receive') }),
    ])
    expect(JSON.stringify(onToolEnd.mock.calls)).not.toContain('restricted')
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it.each(['result', 'refusal'] as const)('collects a %s settling during a yielded side event', async outcome => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const refusal = Object.assign(new Error('Fictional source withdrawn'), { reason: 'authority_changed' })
    const tool = makeTool({ name: 'guardedRead', fn: async () => {
      await gate
      if (outcome === 'refusal') throw refusal
      return { data: 'Fictional successful read' }
    } })
    const executor = createToolExecutor({ tools: new Map([[tool.name, tool]]), context: ctx, loopDetector: createLoopDetector() })
    executor.addTool('call_1', tool.name, {})
    let pending = true
    const iterator = executor.getRemainingResults(() => pending)[Symbol.asyncIterator]()
    expect((await iterator.next()).done).toBe(false)
    pending = false
    release()
    await new Promise(resolve => setTimeout(resolve, 0))
    if (outcome === 'refusal') await expect(iterator.next()).rejects.toBe(refusal)
    else {
      const result = await iterator.next()
      expect(result.done).toBe(false)
      expect(result.value?.blocks).toEqual([expect.objectContaining({ type: 'tool_result', content: 'Fictional successful read' })])
      expect((await iterator.next()).done).toBe(true)
    }
  })

  it('withholds an ambiguous result when live authority changes during execution', async () => {
    const execute = vi.fn(async <T>(operation: () => Promise<T>) => {
      await operation()
      throw Object.assign(new Error('authority changed'), {
        reason: 'authority_changed',
        retrySafe: false,
        operationMayHaveExecuted: true,
      })
    })
    const tool = makeTool({ name: 'write', fn: vi.fn(async () => ({ data: 'secret' })) })
    const executor = createToolExecutor({
      tools: new Map([['write', tool]]),
      context: {
        ...ctx,
        authority: { assertCurrent: vi.fn(async () => {}), execute },
      },
      loopDetector: createLoopDetector(),
    })

    executor.addTool('call_1', 'write', {})
    await expect(drainResults(executor)).rejects.toMatchObject({
      reason: 'authority_changed',
      retrySafe: false,
      operationMayHaveExecuted: true,
    })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('executes a single tool and returns its result', async () => {
    const tools = new Map<string, Tool>([
      ['greet', makeTool({ name: 'greet', isConcurrencySafe: true })],
    ])
    const executor = createToolExecutor({
      tools,
      context: ctx,
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'greet', {})
    const results = await drainResults(executor)
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      type: 'tool_result',
      toolUseId: 'call_1',
      content: 'greet:ok',
    })
  })

  it('preserves the order of tool results matching the order added', async () => {
    const tools = new Map<string, Tool>([
      ['a', makeTool({ name: 'a', isConcurrencySafe: true })],
      ['b', makeTool({ name: 'b', isConcurrencySafe: true })],
      ['c', makeTool({ name: 'c', isConcurrencySafe: true })],
    ])
    const executor = createToolExecutor({
      tools,
      context: ctx,
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'a', {})
    executor.addTool('call_2', 'b', {})
    executor.addTool('call_3', 'c', {})
    const results = await drainResults(executor)
    expect(results.map((r) => 'toolUseId' in r ? r.toolUseId : null)).toEqual(['call_1', 'call_2', 'call_3'])
  })

  it('returns a tool_result with isError when the tool is unknown', async () => {
    const executor = createToolExecutor({
      tools: new Map(),
      context: ctx,
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'ghost_tool', {})
    const results = await drainResults(executor)
    expect(results).toHaveLength(1)
    const r = results[0] as Extract<ContentBlock, { type: 'tool_result' }>
    expect(r.isError).toBe(true)
    expect(String(r.content)).toContain('Unknown tool')
  })

  it('returns an error result when the tool execute throws', async () => {
    const tools = new Map<string, Tool>([
      ['boom', makeTool({
        name: 'boom',
        fn: async () => { throw new Error('kaboom') },
      })],
    ])
    const executor = createToolExecutor({
      tools,
      context: ctx,
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'boom', {})
    const results = await drainResults(executor)
    const r = results[0] as Extract<ContentBlock, { type: 'tool_result' }>
    expect(r.isError).toBe(true)
    expect(String(r.content)).toContain('kaboom')
  })
})

describe('[COMP:engine/tool-executor] result size caps', () => {
  // The global token-budget cap is fixed at 25k tokens in the executor.
  // estimateStringTokens weighs ASCII at ~4 chars/token, so each "x" below
  // costs 0.25 tokens (rounded up per the helper's char-by-char loop).
  // Helpers — keep payload sizes loud about which cap they're targeting.
  const GLOBAL_TOKEN_BUDGET = 25_000
  // Leading "\n\n" included — the executor prepends a blank line so the
  // marker renders distinct from the truncated payload.
  const TRUNCATION_MARKER =
    '\n\n[Response truncated at 25k tokens — narrow your query or paginate.]'

  function asciiOfTokens(approxTokens: number): string {
    // 4 ASCII chars ≈ 1 token under estimateStringTokens. Multiply by 4
    // for the target char length.
    return 'x'.repeat(approxTokens * 4)
  }

  it('passes through a tool result under the global token budget unchanged', async () => {
    // ~10k tokens of ASCII content ≈ 40k chars. Well under 25k budget.
    const payload = asciiOfTokens(10_000)
    const tools = new Map<string, Tool>([
      ['under', makeTool({
        name: 'under',
        isConcurrencySafe: true,
        fn: async () => ({ data: payload }),
      })],
    ])
    const executor = createToolExecutor({
      tools,
      context: ctx,
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'under', {})
    const results = await drainResults(executor)
    const r = results[0] as Extract<ContentBlock, { type: 'tool_result' }>
    expect(r.content).toBe(payload)
    expect(String(r.content)).not.toContain(TRUNCATION_MARKER)
    // Tool reports no error; executor passes `result.isError` through
    // unchanged (omitted → undefined). Capacity caps must NOT flip this
    // to true — assert falsy, allow either undefined or false.
    expect(r.isError).toBeFalsy()
  })

  it('truncates over-budget tool results and appends the marker without flipping isError', async () => {
    // ~30k tokens of ASCII content ≈ 120k chars. Over the 25k budget.
    const payload = asciiOfTokens(30_000)
    const tools = new Map<string, Tool>([
      ['over', makeTool({
        name: 'over',
        isConcurrencySafe: true,
        fn: async () => ({ data: payload }),
      })],
    ])
    const executor = createToolExecutor({
      tools,
      context: ctx,
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'over', {})
    const results = await drainResults(executor)
    const r = results[0] as Extract<ContentBlock, { type: 'tool_result' }>
    const content = String(r.content)
    expect(content.endsWith(TRUNCATION_MARKER)).toBe(true)
    expect(content.length).toBeLessThan(payload.length)
    // Capacity guard — not a failure.
    expect(r.isError).toBeFalsy()
    // Sliced body alone (marker removed) should be at or just over the
    // budget by at most one char's worth of tokens. The walker cuts at
    // the index that crosses the budget, so the body is ≤ BUDGET + 1.
    const body = content.slice(0, content.length - TRUNCATION_MARKER.length)
    // ASCII at 4 chars/token → body chars / 4 ≈ token count.
    const bodyTokens = Math.ceil(body.length / 4)
    expect(bodyTokens).toBeLessThanOrEqual(GLOBAL_TOKEN_BUDGET + 1)
  })

  it('truncates over-budget CJK content safely (1 char ≈ 1 token, naive slice would leak)', async () => {
    // CJK weighs 1 char/token. 30k Chinese chars = 30k tokens — over budget.
    // A naive slice(0, 25_000 * 4) on this would leave ~100k chars =
    // 100k tokens, blowing the budget 4x.
    const payload = '中'.repeat(30_000)
    const tools = new Map<string, Tool>([
      ['cjk_over', makeTool({
        name: 'cjk_over',
        isConcurrencySafe: true,
        fn: async () => ({ data: payload }),
      })],
    ])
    const executor = createToolExecutor({
      tools,
      context: ctx,
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'cjk_over', {})
    const results = await drainResults(executor)
    const r = results[0] as Extract<ContentBlock, { type: 'tool_result' }>
    const content = String(r.content)
    expect(content.endsWith(TRUNCATION_MARKER)).toBe(true)
    const body = content.slice(0, content.length - TRUNCATION_MARKER.length)
    // 1 char ≈ 1 token for CJK → body length ≈ token count. The walker
    // cuts at the index that crosses the budget, so body is ≤ BUDGET.
    // Without CJK-aware truncation, a naive 4 chars/token slice would
    // leave ~100k chars here — a 4× budget leak.
    expect(body.length).toBeLessThanOrEqual(GLOBAL_TOKEN_BUDGET)
  })

  it('per-tool maxResultSizeChars fires first, leaving the global budget a no-op (no double marker)', async () => {
    // 100k chars of ASCII. Per-tool cap at 50k slices first → 50k chars
    // ≈ 12.5k tokens, comfortably under the 25k global budget. Only
    // the per-tool marker should remain.
    const payload = 'x'.repeat(100_000)
    const tools = new Map<string, Tool>([
      ['both_caps', buildTool({
        name: 'both_caps',
        description: 'Tool with per-tool char cap below the global token budget.',
        inputSchema: z.record(z.unknown()),
        isConcurrencySafe: true,
        isReadOnly: true,
        maxResultSizeChars: 50_000,
        async execute() { return { data: payload } },
      })],
    ])
    const executor = createToolExecutor({
      tools,
      context: ctx,
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'both_caps', {})
    const results = await drainResults(executor)
    const r = results[0] as Extract<ContentBlock, { type: 'tool_result' }>
    const content = String(r.content)
    // Per-tool marker present.
    expect(content).toContain('[Result truncated]')
    // Global marker NOT present — sliced content is already under budget.
    expect(content).not.toContain(TRUNCATION_MARKER)
    // Exactly one truncation marker.
    expect(content.match(/\[Result truncated\]/g)?.length).toBe(1)
    expect(r.isError).toBeFalsy()
  })
})

describe('[COMP:engine/tool-executor] error result caps', () => {
  // The catch path is a tool_result finalization site too — a thrown error is
  // unbounded, tool-produced content. Before the cap, a recursive ZodError
  // dumped ~60k tokens through here (2026-06-01 "AI Trading").
  const TRUNCATION_MARKER =
    '\n\n[Response truncated at 25k tokens — narrow your query or paginate.]'
  const GLOBAL_TOKEN_BUDGET = 25_000

  it('caps an over-budget thrown Error message and flips isError to true', async () => {
    // ~30k tokens of ASCII in the thrown message ≈ 120k chars — over budget.
    const huge = 'E'.repeat(GLOBAL_TOKEN_BUDGET * 4 + 4_000)
    const tools = new Map<string, Tool>([
      ['boom', makeTool({
        name: 'boom',
        isConcurrencySafe: true,
        fn: async () => { throw new Error(huge) },
      })],
    ])
    const executor = createToolExecutor({ tools, context: ctx, loopDetector: createLoopDetector() })
    executor.addTool('call_1', 'boom', {})
    const results = await drainResults(executor)
    const r = results[0] as Extract<ContentBlock, { type: 'tool_result' }>
    const content = String(r.content)
    expect(r.isError).toBe(true)
    expect(content.endsWith(TRUNCATION_MARKER)).toBe(true)
    // Capped far below the raw thrown message length.
    expect(content.length).toBeLessThan(huge.length)
    const body = content.slice(0, content.length - TRUNCATION_MARKER.length)
    expect(Math.ceil(body.length / 4)).toBeLessThanOrEqual(GLOBAL_TOKEN_BUDGET + 1)
  })

  it('compacts a ZodError thrown from execute() instead of dumping the recursive union tree', async () => {
    const tools = new Map<string, Tool>([
      ['validate', makeTool({
        name: 'validate',
        isConcurrencySafe: true,
        fn: async () => {
          // invalid_union — ZodError.message would JSON.stringify every branch
          // under `unionErrors`. formatToolError must collapse it.
          z.union([z.object({ a: z.string() }), z.object({ b: z.number() })]).parse({ c: true })
          return { data: 'unreachable' }
        },
      })],
    ])
    const executor = createToolExecutor({ tools, context: ctx, loopDetector: createLoopDetector() })
    executor.addTool('call_1', 'validate', {})
    const results = await drainResults(executor)
    const r = results[0] as Extract<ContentBlock, { type: 'tool_result' }>
    const content = String(r.content)
    expect(r.isError).toBe(true)
    expect(content).toContain('Validation failed')
    // The raw ZodError JSON dump carries this key; the compacted form must not.
    expect(content).not.toContain('unionErrors')
    // Comfortably small — never anywhere near the cap.
    expect(content.length).toBeLessThan(2_000)
    expect(content).not.toContain(TRUNCATION_MARKER)
  })

  it('compacts an inputSchema validation failure to path: message lines', async () => {
    const tools = new Map<string, Tool>([
      ['strict', buildTool({
        name: 'strict',
        description: 'Tool with a strict input schema.',
        inputSchema: z.object({ count: z.number() }),
        isConcurrencySafe: true,
        isReadOnly: true,
        async execute() { return { data: 'ok' } },
      })],
    ])
    const executor = createToolExecutor({ tools, context: ctx, loopDetector: createLoopDetector() })
    // Wrong type for `count` → inputSchema.parse throws a ZodError into the catch.
    executor.addTool('call_1', 'strict', { count: 'not-a-number' })
    const results = await drainResults(executor)
    const r = results[0] as Extract<ContentBlock, { type: 'tool_result' }>
    const content = String(r.content)
    expect(r.isError).toBe(true)
    expect(content).toContain('Validation failed')
    // The failing field path is surfaced, not buried.
    expect(content).toContain('count:')
  })

  // A union mismatch renders in zod as the bare word "Invalid input", naming
  // neither what arrived nor what was allowed. Collapsing the branch errors
  // wholesale (the 2026-06-01 over-correction) made every union param
  // unactionable: the model cannot retry what it cannot see, so it gives up.
  // `listTasks({status})` failed this way 35 times between 2026-07-08 and
  // 2026-08-03, silently dropping a person from each morning digest.
  const STATUSES = ['todo', 'in_progress', 'in_review', 'blocked', 'done', 'archived'] as const
  const statusUnion = z.enum(STATUSES).or(z.array(z.enum(STATUSES)))

  async function formatFor(input: Record<string, unknown>): Promise<string> {
    const tools = new Map<string, Tool>([
      ['listish', buildTool({
        name: 'listish',
        description: 'Tool with a single-or-array enum param.',
        inputSchema: z.object({ status: statusUnion.optional() }),
        isConcurrencySafe: true,
        isReadOnly: true,
        async execute() { return { data: 'ok' } },
      })],
    ])
    const executor = createToolExecutor({ tools, context: ctx, loopDetector: createLoopDetector() })
    executor.addTool('call_1', 'listish', input)
    const results = await drainResults(executor)
    return String((results[0] as Extract<ContentBlock, { type: 'tool_result' }>).content)
  }

  it('names the received value and the allowed set on a union mismatch', async () => {
    // The production shape: a JSON-stringified array.
    const content = await formatFor({ status: '["todo","in_progress","blocked"]' })
    expect(content).toContain('status:')
    // The whole point — the bare zod message is no longer the entire story.
    expect(content).not.toMatch(/status: Invalid input\s*$/)
    // What was allowed…
    expect(content).toContain('todo')
    expect(content).toContain('archived')
    // …and what actually arrived.
    expect(content).toContain('received')
  })

  it('surfaces the offending ARRAY ELEMENT, which is a level deeper than the union', async () => {
    const content = await formatFor({ status: ['todo', 'pending'] })
    // The array branch blames `status.1`; that path is the most useful line in
    // the whole error and must survive the collapse.
    expect(content).toContain('status.1')
    expect(content).toContain('pending')
  })

  it('stays bounded — the caps, not the detail, are what prevent the 2026-06-01 blob', async () => {
    // A union whose branches are themselves large: without caps this is the
    // recursive dump that cost ~60k tokens per loop iteration.
    const fat = z.union([
      z.object({ a: z.string(), b: z.string(), c: z.string(), d: z.string() }),
      z.object({ e: z.string(), f: z.string(), g: z.string(), h: z.string() }),
      z.object({ i: z.string(), j: z.string(), k: z.string(), l: z.string() }),
      z.object({ m: z.string(), n: z.string(), o: z.string(), p: z.string() }),
    ])
    const tools = new Map<string, Tool>([
      ['fat', buildTool({
        name: 'fat',
        description: 'Tool with a fat union param.',
        inputSchema: z.object({ payload: fat }),
        isConcurrencySafe: true,
        isReadOnly: true,
        async execute() { return { data: 'ok' } },
      })],
    ])
    const executor = createToolExecutor({ tools, context: ctx, loopDetector: createLoopDetector() })
    executor.addTool('call_1', 'fat', { payload: { zzz: 1 } })
    const results = await drainResults(executor)
    const content = String((results[0] as Extract<ContentBlock, { type: 'tool_result' }>).content)
    expect(content).not.toContain('unionErrors')
    // 320-char detail budget + the surrounding line, nowhere near the cap.
    expect(content.length).toBeLessThan(1_000)
    expect(content).not.toContain(TRUNCATION_MARKER)
  })
})

describe('[COMP:engine/tool-executor] loop detector integration', () => {
  it('blocks a tool after 5 identical calls with an action-oriented message', async () => {
    const tools = new Map<string, Tool>([
      ['repeat', makeTool({ name: 'repeat', isConcurrencySafe: true })],
    ])
    const loopDetector = createLoopDetector()
    const executor = createToolExecutor({ tools, context: ctx, loopDetector })

    for (let i = 0; i < 5; i++) {
      executor.addTool(`call_${i}`, 'repeat', { x: 'y' })
    }
    const results = await drainResults(executor)
    const blocked = results.filter(
      (r): r is ContentBlock & { type: 'tool_result' } =>
        r.type === 'tool_result' && r.isError === true,
    )
    expect(blocked.length).toBeGreaterThan(0)
    // The action-oriented copy names the tool, the trigger (5+ identical
    // calls), and gives a concrete next step. Earlier ambiguous copy
    // ("repeated calls with identical input exceeded the per-turn limit")
    // produced meta-narration leaks like " Then, answer the user's
    // question." as the model's final text (Anson / GRI 2026-05-27).
    const msg = String(blocked[0].content)
    expect(msg).toContain('"repeat"')
    expect(msg).toMatch(/5\+ times with these exact arguments/)
    expect(msg).toMatch(/change the input|write a direct reply/)
  })

  it('hard_stop returns a machine-readable budget signal with no reply prompt', async () => {
    const tools = new Map<string, Tool>([
      ['ping', makeTool({ name: 'ping', isConcurrencySafe: true })],
    ])
    // Small hard limit so we trip it without also tripping the
    // per-input block threshold (BLOCK_THRESHOLD=5).
    const loopDetector = createLoopDetector({ hardLimit: 3 })
    const executor = createToolExecutor({ tools, context: ctx, loopDetector })

    // All four distinct calls arrive in one parallel batch.
    executor.addTool('call_1', 'ping', { i: 1 })
    executor.addTool('call_2', 'ping', { i: 2 })
    executor.addTool('call_3', 'ping', { i: 3 })
    executor.addTool('call_4', 'ping', { i: 4 })
    const results = await drainResults(executor)
    const hardStopped = results.filter(
      (r): r is ContentBlock & { type: 'tool_result' } =>
        r.type === 'tool_result' &&
        r.isError === true &&
        String(r.content).includes('tool_budget_exhausted'),
    )
    expect(hardStopped.length).toBe(1)
    expect(hardStopped[0]?.toolUseId).toBe('call_4')
    expect(results.filter(result => result.type === 'tool_result' && !result.isError)).toHaveLength(3)
    expect(JSON.parse(String(hardStopped[0].content))).toEqual({
      code: 'tool_budget_exhausted',
      retryable: false,
    })
    expect(String(hardStopped[0].content)).not.toMatch(/reply|user|instruction/i)
  })

  it('fail-streak fuse returns the culprit in a machine-readable stop signal', async () => {
    const tools = new Map<string, Tool>([
      // Not concurrency-safe: execution serializes, so each failure's
      // recordOutcome lands before the next call's loop-detector check.
      ['flaky', makeTool({
        name: 'flaky',
        fn: async () => {
          throw new Error('boom')
        },
      })],
    ])
    const loopDetector = createLoopDetector()
    const executor = createToolExecutor({ tools, context: ctx, loopDetector })

    // FAIL_STREAK_LIMIT genuine failures (varied inputs so the per-input
    // block never fires), then one more call that must hit the latched fuse.
    for (let i = 0; i < 6; i++) {
      executor.addTool(`call_${i}`, 'flaky', { i })
    }
    const results = await drainResults(executor)
    const fuseStopped = results.filter(
      (r): r is ContentBlock & { type: 'tool_result' } =>
        r.type === 'tool_result' &&
        r.isError === true &&
        String(r.content).includes('tool_failure_limit'),
    )
    expect(fuseStopped.length).toBe(1)
    const msg = String(fuseStopped[0].content)
    expect(JSON.parse(msg)).toEqual({
      code: 'tool_failure_limit',
      retryable: false,
      tool: 'flaky',
      consecutiveFailureLimit: 5,
    })
    expect(msg).not.toMatch(/reply|user|instruction/i)
  })

  it('preserves the real failure streak across a local dispatch refusal and counts every attempt', async () => {
    const tool = makeTool({ name: 'lookup', fn: async ({ i }) => i === 4
      ? { data: 'local admission refusal', isError: true, [TOOL_DISPATCH_REFUSED]: true }
      : { data: 'provider failure', isError: true } })
    const loopDetector = createLoopDetector()
    const executor = createToolExecutor({ tools: new Map([[tool.name, tool]]), context: ctx, loopDetector })
    for (let i = 0; i < 7; i++) executor.addTool(`lookup-${i}`, tool.name, { i })
    const results = (await drainResults(executor)).filter(block => block.type === 'tool_result')
    expect(results.map(result => result.content).slice(0, 6)).toEqual([
      'provider failure', 'provider failure', 'provider failure', 'provider failure', 'local admission refusal', 'provider failure',
    ])
    expect(JSON.parse(String(results[6]?.content))).toMatchObject({ code: 'tool_failure_limit' })
    expect(loopDetector.totalToolCalls).toBe(7)
  })
})

describe('[COMP:engine/tool-executor] concurrency rules', () => {
  it('runs concurrency-safe tools in parallel', async () => {
    let concurrent = 0
    let maxConcurrent = 0
    const tools = new Map<string, Tool>([
      ['slow_safe', makeTool({
        name: 'slow_safe',
        isConcurrencySafe: true,
        fn: async () => {
          concurrent++
          maxConcurrent = Math.max(maxConcurrent, concurrent)
          await new Promise((r) => setTimeout(r, 10))
          concurrent--
          return { data: 'done' }
        },
      })],
    ])
    const executor = createToolExecutor({
      tools,
      context: ctx,
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'slow_safe', { a: 1 })
    executor.addTool('call_2', 'slow_safe', { a: 2 })
    executor.addTool('call_3', 'slow_safe', { a: 3 })
    await drainResults(executor)
    expect(maxConcurrent).toBeGreaterThan(1)  // At least 2 ran in parallel
  })

  it('runs non-concurrency-safe tools serially', async () => {
    let concurrent = 0
    let maxConcurrent = 0
    const tools = new Map<string, Tool>([
      ['slow_unsafe', makeTool({
        name: 'slow_unsafe',
        isConcurrencySafe: false,
        fn: async () => {
          concurrent++
          maxConcurrent = Math.max(maxConcurrent, concurrent)
          await new Promise((r) => setTimeout(r, 10))
          concurrent--
          return { data: 'done' }
        },
      })],
    ])
    const executor = createToolExecutor({
      tools,
      context: ctx,
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'slow_unsafe', { a: 1 })
    executor.addTool('call_2', 'slow_unsafe', { a: 2 })
    await drainResults(executor)
    expect(maxConcurrent).toBe(1)  // Never more than 1 at a time
  })
})

describe('[COMP:engine/tool-executor] lifecycle callbacks', () => {
  it('invokes onToolStart and onToolEnd hooks', async () => {
    const starts: string[] = []
    const ends: string[] = []
    const tools = new Map<string, Tool>([
      ['hook_test', makeTool({ name: 'hook_test', isConcurrencySafe: true })],
    ])
    const executor = createToolExecutor({
      tools,
      context: ctx,
      loopDetector: createLoopDetector(),
      onToolStart: (id, name) => starts.push(`${id}:${name}`),
      onToolEnd: (id, name) => ends.push(`${id}:${name}`),
    })
    executor.addTool('call_1', 'hook_test', {})
    await drainResults(executor)
    expect(starts).toEqual(['call_1:hook_test'])
    expect(ends).toEqual(['call_1:hook_test'])
  })
})

describe('[COMP:engine/tool-executor] requiresCapability gate', () => {
  const privilegedTool = buildTool({
    name: 'triage_reader',
    description: 'Capability-gated tool',
    inputSchema: z.record(z.unknown()),
    requiresCapability: 'bug_triage',
    isConcurrencySafe: true,
    async execute() { return { data: 'leaked' } },
  })

  it('rejects gated tools when context.activeCapabilities is not set', async () => {
    const tools = new Map<string, Tool>([['triage_reader', privilegedTool]])
    const executor = createToolExecutor({
      tools,
      context: ctx,
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'triage_reader', {})
    const results = await drainResults(executor)
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ toolUseId: 'call_1', isError: true })
    expect((results[0] as { content: string }).content).toContain("'bug_triage'")
  })

  it('rejects gated tools when the capability is absent from the active set', async () => {
    const tools = new Map<string, Tool>([['triage_reader', privilegedTool]])
    const executor = createToolExecutor({
      tools,
      context: { ...ctx, activeCapabilities: new Set(['cost_audit']) },
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'triage_reader', {})
    const results = await drainResults(executor)
    expect((results[0] as { isError?: boolean }).isError).toBe(true)
  })

  it('allows gated tools when the capability is present', async () => {
    const tools = new Map<string, Tool>([['triage_reader', privilegedTool]])
    const executor = createToolExecutor({
      tools,
      context: { ...ctx, activeCapabilities: new Set(['bug_triage']) },
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'triage_reader', {})
    const results = await drainResults(executor)
    expect(results[0]).toMatchObject({ content: 'leaked' })
  })
})

// ── WU-6.3: tool_invocation approval port ──────────────────────

function makeResolverThatAllows(): ConfirmationResolver {
  return {
    resolve: () => {},
    waitForDecision: async () => ({ decision: 'allow' }),
  }
}

function makeConfirmationTool(opts?: {
  displayLines?: string[]
  describeThrows?: boolean
  allowPersistentApproval?: boolean
}): Tool {
  return buildTool({
    name: 'sensitiveTool',
    description: 'A tool that requires user confirmation before running.',
    inputSchema: z.record(z.unknown()),
    isConcurrencySafe: true,
    requiresConfirmation: true,
    allowPersistentApproval: opts?.allowPersistentApproval,
    async describeConfirmation() {
      if (opts?.describeThrows) throw new Error('describe failed')
      return opts?.displayLines
    },
    async execute() {
      return { data: 'sensitiveTool:ok' }
    },
  })
}

describe('[COMP:engine/tool-executor-approval-refactor] tool_invocation approval port', () => {
  it('calls createToolInvocationApproval with the expected params and forwards approvalId', async () => {
    type PortFn = NonNullable<ToolContext['createToolInvocationApproval']>
    const port = vi.fn<PortFn>(async () => 'approval_abc')
    const onConfirmationRequired = vi.fn<(req: ToolConfirmationRequest) => void>()

    const context: ToolContext = {
      ...ctx,
      createToolInvocationApproval: port,
    }
    const tools = new Map<string, Tool>([
      [
        'sensitiveTool',
        makeConfirmationTool({
          displayLines: ['line A', 'line B'],
          allowPersistentApproval: true,
        }),
      ],
    ])
    const executor = createToolExecutor({
      tools,
      context,
      loopDetector: createLoopDetector(),
      confirmationResolver: makeResolverThatAllows(),
      confirmationTimeoutMs: 300_000,
      onConfirmationRequired,
    })

    const before = Date.now()
    executor.addTool('call_1', 'sensitiveTool', { hello: 'world' })
    const results = await drainResults(executor)

    expect(port).toHaveBeenCalledTimes(1)
    const portArg = port.mock.calls[0]![0]
    expect(portArg.toolName).toBe('sensitiveTool')
    expect(portArg.toolInput).toEqual({ hello: 'world' })
    expect(portArg.description).toBe('A tool that requires user confirmation before running.')
    expect(portArg.displayLines).toEqual(['line A', 'line B'])
    expect(portArg.allowPersistentApproval).toBe(true)
    // expiresAt should be within the timeout window from "now".
    const expectedMin = before + 300_000 - 5_000
    const expectedMax = before + 300_000 + 5_000
    expect(portArg.expiresAt.getTime()).toBeGreaterThanOrEqual(expectedMin)
    expect(portArg.expiresAt.getTime()).toBeLessThanOrEqual(expectedMax)

    expect(onConfirmationRequired).toHaveBeenCalledTimes(1)
    const req = onConfirmationRequired.mock.calls[0]![0]
    expect(req.approvalId).toBe('approval_abc')
    expect(req.toolCallId).toBe('call_1')
    expect(req.displayLines).toEqual(['line A', 'line B'])

    // Tool executed after the allow resolution.
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ toolUseId: 'call_1', content: 'sensitiveTool:ok' })
  })

  it('falls back to in-memory-only mode when the port is absent (no approvalId on the event)', async () => {
    const onConfirmationRequired = vi.fn<(req: ToolConfirmationRequest) => void>()

    const tools = new Map<string, Tool>([['sensitiveTool', makeConfirmationTool()]])
    const executor = createToolExecutor({
      tools,
      context: ctx,  // no createToolInvocationApproval
      loopDetector: createLoopDetector(),
      confirmationResolver: makeResolverThatAllows(),
      onConfirmationRequired,
    })

    executor.addTool('call_1', 'sensitiveTool', {})
    const results = await drainResults(executor)

    expect(onConfirmationRequired).toHaveBeenCalledTimes(1)
    expect(onConfirmationRequired.mock.calls[0]![0].approvalId).toBeUndefined()
    // Tool still executed (Path A).
    expect(results[0]).toMatchObject({ toolUseId: 'call_1', content: 'sensitiveTool:ok' })
  })

  it('fails open when the port throws — emits the event with approvalId undefined and still executes', async () => {
    type PortFn = NonNullable<ToolContext['createToolInvocationApproval']>
    const port = vi.fn<PortFn>(async () => {
      throw new Error('db down')
    })
    const onConfirmationRequired = vi.fn<(req: ToolConfirmationRequest) => void>()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const context: ToolContext = {
      ...ctx,
      createToolInvocationApproval: port,
    }
    const tools = new Map<string, Tool>([['sensitiveTool', makeConfirmationTool()]])
    const executor = createToolExecutor({
      tools,
      context,
      loopDetector: createLoopDetector(),
      confirmationResolver: makeResolverThatAllows(),
      onConfirmationRequired,
    })

    executor.addTool('call_1', 'sensitiveTool', {})
    const results = await drainResults(executor)

    expect(port).toHaveBeenCalledTimes(1)
    expect(onConfirmationRequired).toHaveBeenCalledTimes(1)
    expect(onConfirmationRequired.mock.calls[0]![0].approvalId).toBeUndefined()
    expect(warnSpy).toHaveBeenCalled()
    expect(results[0]).toMatchObject({ toolUseId: 'call_1', content: 'sensitiveTool:ok' })

    warnSpy.mockRestore()
  })

  it('skips the port entirely for tools that do not require confirmation', async () => {
    type PortFn = NonNullable<ToolContext['createToolInvocationApproval']>
    const port = vi.fn<PortFn>(async () => 'should_not_be_used')

    const context: ToolContext = {
      ...ctx,
      createToolInvocationApproval: port,
    }
    const tools = new Map<string, Tool>([
      ['greet', makeTool({ name: 'greet', isConcurrencySafe: true })],
    ])
    const executor = createToolExecutor({
      tools,
      context,
      loopDetector: createLoopDetector(),
      confirmationResolver: makeResolverThatAllows(),
    })

    executor.addTool('call_1', 'greet', {})
    await drainResults(executor)

    expect(port).not.toHaveBeenCalled()
  })
})

// ── Posture A: autonomous approvals-row fallback (no resolver) ──
// write-gating-decision-brief.md §4 — a needs-confirmation tool on an
// autonomous path (no confirmationResolver) MUST NOT execute. With the
// createToolInvocationApproval port present it PARKS (approvals row +
// honest tool result); with no port either it hard-REJECTS.

describe('[COMP:engine/tool-executor-approval-refactor] autonomous approvals-row fallback', () => {
  it('parks (not rejects) a needs-confirmation tool when the port is present and no resolver', async () => {
    type PortFn = NonNullable<ToolContext['createToolInvocationApproval']>
    const port = vi.fn<PortFn>(async () => 'approval_auto_1')

    const context: ToolContext = {
      ...ctx,
      channelType: 'workflow', // autonomous — no live human
      createToolInvocationApproval: port,
    }
    const tools = new Map<string, Tool>([
      ['sensitiveTool', makeConfirmationTool({ displayLines: ['merge X <- Y'] })],
    ])
    const executor = createToolExecutor({
      tools,
      context,
      loopDetector: createLoopDetector(),
      // NO confirmationResolver — this is the autonomous path.
    })

    executor.addTool('call_1', 'sensitiveTool', { hello: 'world' })
    const results = await drainResults(executor)

    // The approvals row was persisted with the enriched preview lines.
    expect(port).toHaveBeenCalledTimes(1)
    const portArg = port.mock.calls[0]![0]
    expect(portArg.toolName).toBe('sensitiveTool')
    expect(portArg.toolInput).toEqual({ hello: 'world' })
    expect(portArg.displayLines).toEqual(['merge X <- Y'])

    // The tool did NOT execute (no 'sensitiveTool:ok'); it parked with an
    // honest isError result that names the approval id and the queue.
    expect(results).toHaveLength(1)
    const r = results[0] as Extract<ContentBlock, { type: 'tool_result' }>
    expect(r.isError).toBe(true)
    expect(String(r.content)).not.toContain('sensitiveTool:ok')
    expect(String(r.content)).toContain('PARKED FOR APPROVAL')
    expect(String(r.content)).toContain('approval_auto_1')
    expect(String(r.content)).toContain('merge X <- Y')
  })

  it('fires onAwaitingApproval with the parked call for the durability checkpoint', async () => {
    type PortFn = NonNullable<ToolContext['createToolInvocationApproval']>
    const port = vi.fn<PortFn>(async () => 'approval_auto_2')
    type AwaitFn = NonNullable<Parameters<typeof createToolExecutor>[0]['onAwaitingApproval']>
    const onAwaitingApproval = vi.fn<AwaitFn>()

    const context: ToolContext = {
      ...ctx,
      channelType: 'assistant-call',
      createToolInvocationApproval: port,
    }
    const tools = new Map<string, Tool>([
      ['sensitiveTool', makeConfirmationTool({ displayLines: ['line A'] })],
    ])
    const executor = createToolExecutor({
      tools,
      context,
      loopDetector: createLoopDetector(),
      onAwaitingApproval,
    })

    executor.addTool('call_1', 'sensitiveTool', { a: 1 })
    await drainResults(executor)

    expect(onAwaitingApproval).toHaveBeenCalledTimes(1)
    const ev = onAwaitingApproval.mock.calls[0]![0]
    expect(ev.approvalId).toBe('approval_auto_2')
    expect(ev.toolCallId).toBe('call_1')
    expect(ev.toolName).toBe('sensitiveTool')
    expect(ev.describeText).toBe('line A')
  })

  it('hard-rejects (fail-closed) when neither a resolver nor the port is present', async () => {
    const tools = new Map<string, Tool>([['sensitiveTool', makeConfirmationTool()]])
    const executor = createToolExecutor({
      tools,
      context: { ...ctx, channelType: 'workflow' }, // no port, no resolver
      loopDetector: createLoopDetector(),
    })

    executor.addTool('call_1', 'sensitiveTool', {})
    const results = await drainResults(executor)

    expect(results).toHaveLength(1)
    const r = results[0] as Extract<ContentBlock, { type: 'tool_result' }>
    expect(r.isError).toBe(true)
    expect(String(r.content)).not.toContain('sensitiveTool:ok')
    expect(String(r.content)).toContain('no confirmation channel is available')
    expect(String(r.content)).toContain('NOT executed')
  })

  it('rejects fail-closed when the port throws — never falls through to execute', async () => {
    type PortFn = NonNullable<ToolContext['createToolInvocationApproval']>
    const port = vi.fn<PortFn>(async () => {
      throw new Error('db down')
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const context: ToolContext = {
      ...ctx,
      channelType: 'workflow',
      createToolInvocationApproval: port,
      // No resolver — autonomous path.
    }
    const tools = new Map<string, Tool>([['sensitiveTool', makeConfirmationTool()]])
    const executor = createToolExecutor({
      tools,
      context,
      loopDetector: createLoopDetector(),
    })

    executor.addTool('call_1', 'sensitiveTool', {})
    const results = await drainResults(executor)

    expect(port).toHaveBeenCalledTimes(1)
    // Fail-CLOSED (unlike the interactive path's fail-OPEN): the tool did
    // NOT execute; it fell through to the hard rejection.
    const r = results[0] as Extract<ContentBlock, { type: 'tool_result' }>
    expect(r.isError).toBe(true)
    expect(String(r.content)).not.toContain('sensitiveTool:ok')
    expect(String(r.content)).toContain('no confirmation channel is available')
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('leaves the interactive resolver path unchanged when a resolver IS present (ignores the port fallback)', async () => {
    type PortFn = NonNullable<ToolContext['createToolInvocationApproval']>
    const port = vi.fn<PortFn>(async () => 'approval_interactive')

    const context: ToolContext = {
      ...ctx,
      channelType: 'web', // interactive
      createToolInvocationApproval: port,
    }
    const tools = new Map<string, Tool>([['sensitiveTool', makeConfirmationTool()]])
    const executor = createToolExecutor({
      tools,
      context,
      loopDetector: createLoopDetector(),
      confirmationResolver: makeResolverThatAllows(), // human says allow
    })

    executor.addTool('call_1', 'sensitiveTool', {})
    const results = await drainResults(executor)

    // The interactive branch (resolver present) ran: the tool executed
    // after the allow, and did NOT take the autonomous "parked" path.
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ toolUseId: 'call_1', content: 'sensitiveTool:ok' })
    const r = results[0] as Extract<ContentBlock, { type: 'tool_result' }>
    expect(String(r.content)).not.toContain('PARKED FOR APPROVAL')
    // The port was still used (interactive branch persists a row too), but
    // exactly once, and the tool ran — proving no double-park.
    expect(port).toHaveBeenCalledTimes(1)
  })
})

describe('[COMP:office/pdf-tools] durable attended confirmation', () => {
  function durableTool(run: (context: ToolContext) => void = () => {}): Tool {
    return buildTool({
      name: 'placePdfSignature',
      description: 'Place an image signature at an exact PDF target.',
      inputSchema: z.object({ artifactId: z.string() }),
      isConcurrencySafe: false,
      isReadOnly: false,
      requiresConfirmation: true,
      confirmationMode: 'durable_attended',
      allowPersistentApproval: false,
      async execute(_input, context) {
        run(context)
        return { data: 'placed' }
      },
    })
  }

  it.each(['workflow', 'assistant-call', 'scheduled'])('refuses an unattended %s lane without parking or executing', async (channelType) => {
    type PortFn = NonNullable<ToolContext['createToolInvocationApproval']>
    const createApproval = vi.fn<PortFn>(async () => 'approval-1')
    const run = vi.fn()
    const executor = createToolExecutor({
      tools: new Map([['placePdfSignature', durableTool(run)]]),
      context: { ...ctx, channelType, createToolInvocationApproval: createApproval },
      loopDetector: createLoopDetector(),
      permissionGrantEvaluator: async () => ({
        kind: 'allow', workflowRunId: 'run-1',
        grant: { action_kind: 'placePdfSignature', grant: 'allow' },
      }),
    })
    executor.addTool('call-1', 'placePdfSignature', { artifactId: 'artifact-1' })
    const [result] = await drainResults(executor) as Array<Extract<ContentBlock, { type: 'tool_result' }>>
    expect(result.isError).toBe(true)
    expect(String(result.content)).toContain('no confirmation channel is available')
    expect(String(result.content)).not.toContain('PARKED FOR APPROVAL')
    expect(createApproval).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it('requires a persisted receipt even when a live human allows the call', async () => {
    const run = vi.fn()
    const executor = createToolExecutor({
      tools: new Map([['placePdfSignature', durableTool(run)]]),
      context: ctx,
      loopDetector: createLoopDetector(),
      confirmationResolver: makeResolverThatAllows(),
    })
    executor.addTool('call-1', 'placePdfSignature', { artifactId: 'artifact-1' })
    const [result] = await drainResults(executor) as Array<Extract<ContentBlock, { type: 'tool_result' }>>
    expect(result.isError).toBe(true)
    expect(String(result.content)).toContain('durable attended approval')
    expect(run).not.toHaveBeenCalled()
  })

  it('stamps the authenticated approval receipt into the executing context', async () => {
    const run = vi.fn()
    const executor = createToolExecutor({
      tools: new Map([['placePdfSignature', durableTool(run)]]),
      context: { ...ctx, createToolInvocationApproval: async () => 'approval-42' },
      loopDetector: createLoopDetector(),
      confirmationResolver: makeResolverThatAllows(),
    })
    executor.addTool('call-1', 'placePdfSignature', { artifactId: 'artifact-1' })
    const [result] = await drainResults(executor) as Array<Extract<ContentBlock, { type: 'tool_result' }>>
    expect(result.isError).toBeFalsy()
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      approvedToolInvocation: {
        approvalId: 'approval-42',
        approverUserId: 'u1',
        toolName: 'placePdfSignature',
      },
    }))
  })

  it('refuses an always-allow decision instead of converting it into execution', async () => {
    const run = vi.fn()
    const executor = createToolExecutor({
      tools: new Map([['placePdfSignature', durableTool(run)]]),
      context: { ...ctx, createToolInvocationApproval: async () => 'approval-43' },
      loopDetector: createLoopDetector(),
      confirmationResolver: { resolve: () => {}, waitForDecision: async () => ({ decision: 'always_allow' }) },
    })
    executor.addTool('call-1', 'placePdfSignature', { artifactId: 'artifact-1' })
    const [result] = await drainResults(executor) as Array<Extract<ContentBlock, { type: 'tool_result' }>>
    expect(result.isError).toBe(true)
    expect(String(result.content)).toContain('one-time attended approval')
    expect(run).not.toHaveBeenCalled()
  })
})

describe('[COMP:engine/tool-executor] image tool results', () => {
  it('emits ToolResult.images as image blocks right after the tool_result', async () => {
    const framesTool = buildTool({
      name: 'getFrames',
      description: 'returns frames',
      inputSchema: z.record(z.unknown()),
      isConcurrencySafe: true,
      isReadOnly: true,
      async execute() {
        return {
          data: '[returned 2 image(s)]',
          images: [
            { mimeType: 'image/jpeg', data: 'AAA' },
            { mimeType: 'image/png', data: 'BBB' },
          ],
        }
      },
    })
    const executor = createToolExecutor({
      tools: new Map<string, Tool>([['getFrames', framesTool]]),
      context: ctx,
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'getFrames', {})
    const results = await drainResults(executor)

    // tool_result first, then one image block per returned frame, in order.
    expect(results).toHaveLength(3)
    expect(results[0]).toMatchObject({ type: 'tool_result', toolUseId: 'call_1' })
    expect(results[1]).toEqual({ type: 'image', mimeType: 'image/jpeg', data: 'AAA' })
    expect(results[2]).toEqual({ type: 'image', mimeType: 'image/png', data: 'BBB' })
  })

  it('drops images with empty data', async () => {
    const tool = buildTool({
      name: 'mixed',
      description: 'mixed images',
      inputSchema: z.record(z.unknown()),
      isConcurrencySafe: true,
      isReadOnly: true,
      async execute() {
        return {
          data: 'ok',
          images: [
            { mimeType: 'image/jpeg', data: 'GOOD' },
            { mimeType: 'image/png', data: '' }, // empty data -> dropped
          ],
        }
      },
    })
    const executor = createToolExecutor({
      tools: new Map<string, Tool>([['mixed', tool]]),
      context: ctx,
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'mixed', {})
    const results = await drainResults(executor)

    expect(results).toHaveLength(2)
    expect(results[1]).toEqual({ type: 'image', mimeType: 'image/jpeg', data: 'GOOD' })
  })
})

describe('[COMP:engine/tool-executor] identifier-provenance write-gate', () => {
  function gatedCtx() {
    const evidence = new EvidenceAccumulator({ gatedTools: ['saveContact'] })
    return { ...ctx, evidence }
  }

  it('rejects a gated write whose identifier was never observed, without executing it', async () => {
    const executed = vi.fn()
    const tools = new Map<string, Tool>([
      ['saveContact', makeTool({
        name: 'saveContact',
        fn: async () => {
          executed()
          return { data: 'saved' }
        },
      })],
    ])
    const executor = createToolExecutor({
      tools,
      context: gatedCtx(),
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'saveContact', {
      name: 'Vicky Chen',
      email: 'vicky.chen@slowood.hk',
    })
    const results = await drainResults(executor)
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ type: 'tool_result', isError: true })
    const content = (results[0] as { content: string }).content
    expect(content).toContain('identifier_not_in_evidence')
    expect(content).toContain('vicky.chen@slowood.hk')
    expect(content).toContain('not verified')
    expect(executed).not.toHaveBeenCalled()
  })

  it('allows the write once the identifier appeared in an earlier tool result', async () => {
    const context = gatedCtx()
    const tools = new Map<string, Tool>([
      ['urlReader', makeTool({
        name: 'urlReader',
        isConcurrencySafe: true,
        fn: async () => ({ data: 'Contact page: write to vicky.chen@slowood.hk' }),
      })],
      ['saveContact', makeTool({ name: 'saveContact' })],
    ])
    const readExecutor = createToolExecutor({ tools, context, loopDetector: createLoopDetector() })
    readExecutor.addTool('call_1', 'urlReader', { url: 'https://slowood.hk/contact' })
    await drainResults(readExecutor)

    // Fresh per-turn executor, same threaded context — mirrors queryLoop.
    const writeExecutor = createToolExecutor({ tools, context, loopDetector: createLoopDetector() })
    writeExecutor.addTool('call_2', 'saveContact', { email: 'vicky.chen@slowood.hk' })
    const results = await drainResults(writeExecutor)
    expect(results[0]).toMatchObject({ type: 'tool_result', content: 'saveContact:ok' })
  })

  it('does not count a query echo or an error result as evidence', async () => {
    const context = gatedCtx()
    const tools = new Map<string, Tool>([
      ['webSearch', makeTool({
        name: 'webSearch',
        isConcurrencySafe: true,
        fn: async (input) => ({ data: { query: input.query, results: [] } }),
      })],
      ['failingReader', makeTool({
        name: 'failingReader',
        isConcurrencySafe: true,
        fn: async () => ({ data: 'fetch failed for https://instagram.com/slowoodx', isError: true }),
      })],
      ['saveContact', makeTool({ name: 'saveContact' })],
    ])
    const gather = createToolExecutor({ tools, context, loopDetector: createLoopDetector() })
    gather.addTool('call_1', 'webSearch', { query: 'vicky.chen@slowood.hk' })
    gather.addTool('call_2', 'failingReader', { url: 'https://instagram.com/slowoodx' })
    await drainResults(gather)

    const write = createToolExecutor({ tools, context, loopDetector: createLoopDetector() })
    write.addTool('call_3', 'saveContact', {
      email: 'vicky.chen@slowood.hk',
      instagram: 'https://instagram.com/slowoodx',
    })
    const results = await drainResults(write)
    expect(results[0]).toMatchObject({ type: 'tool_result', isError: true })
    const content = (results[0] as { content: string }).content
    expect(content).toContain('vicky.chen@slowood.hk')
    expect(content).toContain('instagram.com/slowoodx')
  })

  it('leaves non-gated tools untouched even with unobserved identifiers', async () => {
    const tools = new Map<string, Tool>([
      ['draftNote', makeTool({ name: 'draftNote' })],
    ])
    const executor = createToolExecutor({
      tools,
      context: gatedCtx(),
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'draftNote', { text: 'try hello@nowhere.com' })
    const results = await drainResults(executor)
    expect(results[0]).toMatchObject({ type: 'tool_result', content: 'draftNote:ok' })
  })

  it('accepts identifiers seeded from caller-provided material', async () => {
    const context = gatedCtx()
    context.evidence.note('Step instruction: follow up with ops@fls.com.hk')
    const tools = new Map<string, Tool>([
      ['saveContact', makeTool({ name: 'saveContact' })],
    ])
    const executor = createToolExecutor({ tools, context, loopDetector: createLoopDetector() })
    executor.addTool('call_1', 'saveContact', { email: 'ops@fls.com.hk' })
    const results = await drainResults(executor)
    expect(results[0]).toMatchObject({ type: 'tool_result', content: 'saveContact:ok' })
  })

  it('runs normally when no accumulator is threaded (feature off)', async () => {
    const tools = new Map<string, Tool>([
      ['saveContact', makeTool({ name: 'saveContact' })],
    ])
    const executor = createToolExecutor({ tools, context: ctx, loopDetector: createLoopDetector() })
    executor.addTool('call_1', 'saveContact', { email: 'anyone@anywhere.com' })
    const results = await drainResults(executor)
    expect(results[0]).toMatchObject({ type: 'tool_result', content: 'saveContact:ok' })
  })
})

// ── Declined-confirmation copy ─────────────────────────────────
// Regression cover for the 2026-07-21 incident: a declined Gmail send left
// "Capability unavailable for this conversation." in the transcript, and on
// the NEXT turn (fresh `deniedTools`, Gmail re-injected and usable) the model
// read that line, concluded the capability was gone, and told the user to run
// `/connect gmail`. The block is per-turn; the copy must say so, must not
// diagnose a connection problem, and must not invite a reconnect remedy.
// Spec: docs/architecture/engine/tool-executor.md → "Declined confirmations".

function makeResolverThatDenies(): ConfirmationResolver {
  return { resolve: () => {}, waitForDecision: async () => ({ decision: 'deny' }) }
}

/** Denies AND attaches a note, exercising the deny-with-comment path. */
function makeResolverThatDeniesWith(comment: string): ConfirmationResolver {
  return { resolve: () => {}, waitForDecision: async () => ({ decision: 'deny', comment }) }
}

function makeResolverThatTimesOut(): ConfirmationResolver {
  return {
    resolve: () => {},
    waitForDecision: async () => {
      throw new Error('timeout')
    },
  }
}

/** Narrow a drained block to its tool_result content string. */
function toolResultContent(block: ContentBlock): string {
  if (block.type !== 'tool_result') {
    throw new Error(`expected a tool_result block, got "${block.type}"`)
  }
  return String(block.content)
}

/** Every decline result must hold these three properties. */
function expectHonestDeclineCopy(content: string, toolName: string): void {
  expect(content).toContain(toolName)
  // 1. True scope — the block lasts this turn, not the conversation.
  expect(content).not.toContain('for this conversation')
  expect(content).toContain('next turn')
  // 2. Right diagnosis — not a connection/auth/setup failure.
  expect(content).toContain('NOT a connection, authorization, or setup problem')
  // 3. Right remedy — never send the user to reconnect or /connect.
  expect(content).toContain('Do NOT tell the user to reconnect')
  expect(content).toContain('/connect')
}

describe('[COMP:engine/decline-copy] Declined-confirmation tool_result copy', () => {
  it('reports a denied confirmation as a per-turn decline, not a lost capability', async () => {
    const tools = new Map<string, Tool>([['sensitiveTool', makeConfirmationTool()]])
    const executor = createToolExecutor({
      tools,
      context: ctx,
      loopDetector: createLoopDetector(),
      confirmationResolver: makeResolverThatDenies(),
      onConfirmationRequired: () => {},
    })
    executor.addTool('call_1', 'sensitiveTool', {})
    const results = await drainResults(executor)

    expect(results[0]).toMatchObject({ isError: true })
    const content = toolResultContent(results[0])
    expectHonestDeclineCopy(content, 'sensitiveTool')
    expect(content).toContain('declined the confirmation prompt')
  })

  it('carries a deny-with-comment note into the result as a revise instruction', async () => {
    const tools = new Map<string, Tool>([['sensitiveTool', makeConfirmationTool()]])
    const executor = createToolExecutor({
      tools,
      context: ctx,
      loopDetector: createLoopDetector(),
      confirmationResolver: makeResolverThatDeniesWith(
        'do not ask for an app password, it is already set up',
      ),
      onConfirmationRequired: () => {},
    })
    executor.addTool('call_1', 'sensitiveTool', {})
    const results = await drainResults(executor)

    expect(results[0]).toMatchObject({ isError: true })
    const content = toolResultContent(results[0])
    // Still honest about scope/diagnosis/remedy — the note does not weaken it.
    expectHonestDeclineCopy(content, 'sensitiveTool')
    // The user's note is quoted and framed as an instruction to revise.
    expect(content).toContain('do not ask for an app password, it is already set up')
    expect(content).toContain('instruction')
  })

  it('reports an expired confirmation the same way, naming the timeout', async () => {
    const tools = new Map<string, Tool>([['sensitiveTool', makeConfirmationTool()]])
    const executor = createToolExecutor({
      tools,
      context: ctx,
      loopDetector: createLoopDetector(),
      confirmationResolver: makeResolverThatTimesOut(),
      onConfirmationRequired: () => {},
    })
    executor.addTool('call_1', 'sensitiveTool', {})
    const results = await drainResults(executor)

    expect(results[0]).toMatchObject({ isError: true })
    const content = toolResultContent(results[0])
    expectHonestDeclineCopy(content, 'sensitiveTool')
    expect(content).toContain('expired')
  })

  it('refuses a re-call within the same turn without re-prompting or claiming disconnection', async () => {
    const notify = vi.fn<(req: ToolConfirmationRequest) => void>()
    const tools = new Map<string, Tool>([['sensitiveTool', makeConfirmationTool()]])
    const executor = createToolExecutor({
      tools,
      context: ctx,
      loopDetector: createLoopDetector(),
      confirmationResolver: makeResolverThatDenies(),
      onConfirmationRequired: notify,
    })
    executor.addTool('call_1', 'sensitiveTool', {})
    await drainResults(executor)
    executor.addTool('call_2', 'sensitiveTool', {})
    const second = await drainResults(executor)

    // The user is prompted once, not once per retry.
    expect(notify).toHaveBeenCalledTimes(1)
    expect(second[0]).toMatchObject({ isError: true })
    const content = toolResultContent(second[0])
    expectHonestDeclineCopy(content, 'sensitiveTool')
    expect(content).toContain('earlier in this same turn')
  })
})

describe('[COMP:engine/tool-executor] renderToolResultData — failure-object unwrapping', () => {
  it('unwraps a one-key { error } failure object to its bare string', () => {
    expect(renderToolResultData({ error: 'Retrieval requires a workspace.' }, true))
      .toBe('Retrieval requires a workspace.')
    expect(renderToolResultData({ message: 'Thread not found.' }, true))
      .toBe('Thread not found.')
  })

  it('keeps multi-key failure objects as JSON (their extra keys are load-bearing)', () => {
    const data = { kind: 'stale_page', message: 'Stale page', expectedVersion: 3 }
    expect(renderToolResultData(data, true)).toBe(JSON.stringify(data))
  })

  it('never unwraps success payloads or non-string error values', () => {
    expect(renderToolResultData({ error: 'looks like a failure' }, false))
      .toBe(JSON.stringify({ error: 'looks like a failure' }))
    expect(renderToolResultData({ error: { code: 7 } }, true))
      .toBe(JSON.stringify({ error: { code: 7 } }))
    expect(renderToolResultData(['a', 'b'], true)).toBe(JSON.stringify(['a', 'b']))
    expect(renderToolResultData('plain', true)).toBe('plain')
  })
})

describe('[COMP:engine/tool-executor] liveness: per-tool timer vs abandonment', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  it('resumes the remaining execution budget after an inner confirmation', async () => {
    vi.useFakeTimers()
    try {
      const observed: boolean[] = []
      const tool = buildTool({
        name: 'gateway', description: 'A connector with an inner confirmation',
        inputSchema: z.record(z.unknown()), timeoutMs: 100,
        async execute(_input, context) {
          await sleep(60)
          await context.parkForConfirmation!(() => sleep(500))
          await sleep(30)
          observed.push(context.abortSignal.aborted)
          await sleep(20)
          observed.push(context.abortSignal.aborted)
          return { data: 'finished' }
        },
      })
      const executor = createToolExecutor({
        tools: new Map([[tool.name, tool]]), context: ctx, loopDetector: createLoopDetector(),
      })
      executor.addTool('call', tool.name, {})
      const results = drainResults(executor)
      await vi.runAllTimersAsync()
      await results
      expect(observed).toEqual([false, true])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a finite timeoutMs aborts the tool signal but does NOT abandon the call - a slow tool that ignores the signal still returns its real result', async () => {
    let sawAbort = false
    const slow = buildTool({
      name: 'slow',
      description: 'slow but successful',
      inputSchema: z.record(z.unknown()),
      timeoutMs: 20,
      async execute(_input, context) {
        context.abortSignal.addEventListener('abort', () => { sawAbort = true }, { once: true })
        await sleep(80)
        return { data: 'landed' }
      },
    })
    const executor = createToolExecutor({
      tools: new Map([['slow', slow]]),
      context: ctx,
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'slow', {})
    const results = await drainResults(executor)
    expect(sawAbort).toBe(true)
    // The model sees what actually happened, never a "timed out" for a
    // send that landed (a race here would turn a slow send into a double send).
    expect(results[0]).toMatchObject({ content: 'landed' })
    expect((results[0] as { isError?: boolean }).isError).not.toBe(true)
  })

  it('NO_TOOL_TIMEOUT arms no per-tool timer', async () => {
    const { NO_TOOL_TIMEOUT } = await import('../tool-executor.js')
    let aborted = false
    const untimed = buildTool({
      name: 'untimed',
      description: 'no wall-clock',
      inputSchema: z.record(z.unknown()),
      timeoutMs: NO_TOOL_TIMEOUT,
      async execute(_input, context) {
        await sleep(60)
        aborted = context.abortSignal.aborted
        return { data: 'ok' }
      },
    })
    const executor = createToolExecutor({
      tools: new Map([['untimed', untimed]]),
      context: ctx,
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'untimed', {})
    await vi.waitFor(() => expect(executor.holdsProgressBoundBatch('call_1')).toBe(true), { interval: 5 })
    expect(executor.holdsProgressBoundBatch('other')).toBe(false)
    await drainResults(executor)
    expect(executor.holdsProgressBoundBatch('call_1')).toBe(false)
    expect(aborted).toBe(false)
  })

  it('a parent abort ABANDONS a tool that ignores its signal - the loop is not pinned on it', async () => {
    const parent = new AbortController()
    const stuck = buildTool({
      name: 'stuck',
      description: 'never returns',
      inputSchema: z.record(z.unknown()),
      timeoutMs: Number.POSITIVE_INFINITY,
      async execute() {
        await new Promise(() => {})
        return { data: 'unreachable' }
      },
    })
    const executor = createToolExecutor({
      tools: new Map([['stuck', stuck]]),
      context: { ...ctx, abortSignal: parent.signal },
      loopDetector: createLoopDetector(),
    })
    executor.addTool('call_1', 'stuck', {})
    setTimeout(() => parent.abort(new Error('run stopped')), 30)
    const started = Date.now()
    const results = await drainResults(executor)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(results[0]).toMatchObject({ isError: true })
    expect((results[0] as { content: string }).content).toMatch(/run stopped/)
  })

  it('a tool waiting on a human confirmation pauses the liveness clock', async () => {
    const pause = vi.fn()
    const resume = vi.fn()
    const touch = vi.fn()
    let decide: ((d: { decision: 'allow' | 'deny' | 'always_allow' | 'always_deny'; comment?: string }) => void) | undefined
    const resolver: ConfirmationResolver = {
      waitForDecision: () => new Promise((resolve) => { decide = resolve }),
      resolve: () => {},
    } as unknown as ConfirmationResolver
    const gated = buildTool({
      name: 'gated',
      description: 'needs confirmation',
      inputSchema: z.record(z.unknown()),
      requiresConfirmation: true,
      async execute() {
        return { data: 'ran' }
      },
    })
    const executor = createToolExecutor({
      tools: new Map([['gated', gated]]),
      context: { ...ctx, progress: { touch, pause, resume } },
      loopDetector: createLoopDetector(),
      confirmationResolver: resolver,
      onConfirmationRequired: () => {},
    })
    executor.addTool('call_1', 'gated', {})
    await sleep(20)
    expect(pause).toHaveBeenCalledTimes(1)
    expect(resume).not.toHaveBeenCalled()
    decide!({ decision: 'allow' })
    const results = await drainResults(executor)
    expect(resume).toHaveBeenCalledTimes(1)
    expect(results[0]).toMatchObject({ content: 'ran' })
    expect(touch).toHaveBeenCalledWith('tool_start:gated')
    expect(touch).toHaveBeenCalledWith('tool_end:gated')
  })
})


describe('[COMP:engine/tool-executor] mini-app invocation gate', () => {
  it('refuses a stale tool when its write set is off before confirmation or mutation', async () => {
    const execute = vi.fn(async () => ({ data: 'saved' }))
    const confirm = vi.fn(async () => true)
    const tool = buildTool({ name: 'officeEdit', description: 'Edit office', inputSchema: z.object({}), requiresCapability: 'office', resolveConfirmation: confirm, execute })
    const executor = createToolExecutor({ tools: new Map([[tool.name, tool]]), context: { ...ctx, activeCapabilities: new Set(['office', 'home_app:office:read']) }, loopDetector: createLoopDetector() })
    executor.addTool('call_1', tool.name, {})
    const results = await drainResults(executor)
    expect(results[0]).toMatchObject({ isError: true })
    expect((results[0] as { content: string }).content).toContain('home_app:office:write')
    expect(confirm).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })
})


describe('[COMP:engine/tool-executor] rejected asynchronous setup', () => {
  // The unrepaired executor leaves its real collector waiting forever and
  // emits an unhandled rejection. Isolate that failure in a bounded child so
  // this regression cannot strand the test runner's generator or pollers.
  function rejectedSetup(hook: 'confirmation' | 'permission', failure: 'ordinary' | 'huge' | 'authority') {
    const executorUrl = new URL('../tool-executor.ts', import.meta.url).href
    const detectorUrl = new URL('../loop-detector.ts', import.meta.url).href
    const program = `
      import { createToolExecutor } from ${JSON.stringify(executorUrl)};
      import { createLoopDetector } from ${JSON.stringify(detectorUrl)};
      import { z } from 'zod';
      const hook = ${JSON.stringify(hook)}, failureKind = ${JSON.stringify(failure)};
      const failure = failureKind === 'authority'
        ? Object.assign(new Error('Current authority unavailable'), { reason: 'authority_changed', retrySafe: false, operationMayHaveExecuted: true })
        : new Error(failureKind === 'huge' ? 'x'.repeat(200_000) : 'Policy lookup unavailable');
      const unhandled = [];
      process.on('unhandledRejection', error => unhandled.push(error === failure));
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      const rejectSetup = async () => { await gate; throw failure; };
      let executed = 0, followingExecuted = 0, confirmations = 0;
      const outcomes = [];
      const detector = createLoopDetector();
      const recordOutcome = detector.recordOutcome.bind(detector);
      detector.recordOutcome = (name, failed) => { outcomes.push([name, failed]); recordOutcome(name, failed); };
      const guarded = {
        name: 'guarded', description: 'Fictional governed operation', inputSchema: z.object({}),
        isConcurrencySafe: false, requiresConfirmation: true,
        ...(hook === 'confirmation' ? { resolveConfirmation: rejectSetup } : {}),
        execute: async () => { executed++; return { data: 'Unexpected mutation' }; },
      };
      const following = {
        name: 'following', description: 'Independent fictional read', inputSchema: z.object({}),
        isConcurrencySafe: false, isReadOnly: true,
        execute: async () => { followingExecuted++; return { data: 'Following result' }; },
      };
      const executor = createToolExecutor({
        tools: new Map([['guarded', guarded], ['following', following]]),
        context: { assistantId: 'assistant', userId: 'reader', sessionId: 'session', appId: 'Use Brian', channelType: 'web', channelId: 'chat', abortSignal: new AbortController().signal },
        loopDetector: detector,
        confirmationResolver: { waitForDecision: async () => { confirmations++; return { decision: 'allow' }; }, resolve() {} },
        onConfirmationRequired: () => { confirmations++; },
        ...(hook === 'permission' ? { permissionGrantEvaluator: rejectSetup } : {}),
      });
      executor.addTool('guarded-call', 'guarded', {});
      executor.addTool('following-call', 'following', {});
      const drain = (async () => {
        const blocks = [];
        for await (const batch of executor.getRemainingResults()) blocks.push(...batch.blocks);
        return blocks;
      })();
      let finished = false;
      const finish = result => {
        if (finished) return;
        finished = true;
        process.stdout.write(JSON.stringify({ ...result, executed, followingExecuted, confirmations, outcomes, unhandled, pendingCount: executor.pendingCount }) + '\\n', () => process.exit(0));
      };
      setTimeout(() => finish({ kind: 'pending' }), 300);
      drain.then(blocks => finish({ kind: 'results', blocks }), error => finish({
        kind: 'fatal', sameError: error === failure, reason: error.reason, retrySafe: error.retrySafe, operationMayHaveExecuted: error.operationMayHaveExecuted,
      }));
      release();
    `
    const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], {
      cwd: fileURLToPath(new URL('../../..', import.meta.url)),
      encoding: 'utf8', timeout: 5_000, maxBuffer: 512_000,
    })
    return JSON.parse(output.trim().split('\n').at(-1)!) as {
      kind: string; blocks: Array<{ toolUseId: string; content: string; isError?: boolean }>;
      executed: number; followingExecuted: number; confirmations: number; outcomes: Array<[string, boolean]>;
      unhandled: boolean[]; pendingCount: number; sameError?: boolean; reason?: string;
      retrySafe?: boolean; operationMayHaveExecuted?: boolean;
    }
  }

  it.each(['confirmation', 'permission'] as const)('settles a rejected %s hook and drains following tools in order', hook => {
    const result = rejectedSetup(hook, 'ordinary')
    expect(result.kind).toBe('results')
    expect(result.blocks.map(block => block.toolUseId)).toEqual(['guarded-call', 'following-call'])
    expect(result.blocks[0]).toMatchObject({ isError: true, content: 'Error: Policy lookup unavailable' })
    expect(result.blocks[1]).toMatchObject({ content: 'Following result' })
    expect(result.executed).toBe(0)
    expect(result.confirmations).toBe(0)
    expect(result.followingExecuted).toBe(1)
    expect(result.outcomes).toContainEqual(['guarded', true])
    expect(result.unhandled).toEqual([])
    expect(result.pendingCount).toBe(0)
  })

  it('caps an oversized setup rejection using the existing error-result budget', () => {
    const result = rejectedSetup('confirmation', 'huge')
    expect(result.kind).toBe('results')
    expect(result.blocks[0]!.isError).toBe(true)
    expect(result.blocks[0]!.content.length).toBeLessThan(101_000)
    expect(result.blocks[0]!.content).toContain('[Response truncated at 25k tokens')
    expect(result.executed).toBe(0)
    expect(result.confirmations).toBe(0)
    expect(result.unhandled).toEqual([])
  })

  it.each(['confirmation', 'permission'] as const)('propagates the identical fatal authority error from a rejected %s hook', hook => {
    const result = rejectedSetup(hook, 'authority')
    expect(result.kind).toBe('fatal')
    expect(result).toMatchObject({ sameError: true, reason: 'authority_changed', retrySafe: false, operationMayHaveExecuted: true })
    expect(result.executed).toBe(0)
    expect(result.confirmations).toBe(0)
    expect(result.outcomes).not.toContainEqual(['guarded', true])
    expect(result.unhandled).toEqual([])
  })
})

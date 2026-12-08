import { resolveDurableResumePolicy } from '../../turn/prepare.js'
import { describe, it, expect, vi } from 'vitest'
import { z } from 'zod'
import { buildTool, type Tool, type ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import { createExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { resolveResumeOutcomeNote } from '../session-resume-replay.js'
import { MODEL_MAP } from '../../model-resolution.js'

// ─────────────────────────────────────────────────────────────────────
// `resolveResumeOutcomeNote` (WU-6.4 — Path B durable chat resume).
// Pins the outcome-note branching the resume worker hands to the
// continuation turn: approved runs the frozen tool; rejected / expired /
// missing-tool / bad-input / tool-error all resolve to a relayable note
// rather than throwing.
// ─────────────────────────────────────────────────────────────────────

const context: ToolContext = {
  userId: 'user-1',
  assistantId: 'asst-1',
  sessionId: 'sess-1',
  appId: 'Use Brian',
  channelType: 'web',
  channelId: 'web-1',
  abortSignal: new AbortController().signal,
}

function toolMap(...tools: Tool[]): Map<string, Tool> {
  return new Map(tools.map((t) => [t.name, t]))
}

const okTool = buildTool({
  name: 'sendThing',
  description: 'send a thing',
  inputSchema: z.object({ to: z.string() }),
  isReadOnly: false,
  isConcurrencySafe: false,
  async execute(input) {
    return { data: `sent to ${(input as { to: string }).to}` }
  },
})

describe('[COMP:brain/session-resume-worker] resolveResumeOutcomeNote', () => {
  it('applies the receiving conversation scope before replay and before writing its continuation note', async () => {
    const destination = { clearance: 'internal' as const, compartments: [], projectIds: [] }
    const scopeAccumulator = new ContextScopeAccumulator()
    const executionContext = createExecutionContext({
      identity: { kind: 'system', purpose: 'session_resume', jobId: 'fixture-approval' },
      ownership: { kind: 'workspace', workspaceId: 'workspace' },
      access: { userId: context.userId, workspaceId: 'workspace', assistantId: context.assistantId, assistantKind: 'standard',
        ...destination, mutationCompartments: [], visibilityAssistantIds: [context.assistantId] },
      writeDefaults: { compartments: [], projectIds: [] }, destination, lifecycle: { ...context },
      authority: { assertCurrent: async () => {}, execute: run => run() },
    })
    const execute = vi.fn(async () => ({ data: 'private response', scopeEvidence: { sensitivity: 'confidential' as const } }))
    const tool = buildTool({ name: 'sendThing', description: 'Send a thing', inputSchema: z.object({ compartments: z.array(z.string()) }),
      isReadOnly: false, execute })
    const replay = (compartments: string[]) => resolveResumeOutcomeNote(toolMap(tool), {
      suspendedToolName: tool.name, suspendedToolInput: { compartments }, approvalStatus: 'approved',
      rejectReason: null, answerText: null, approvalKind: 'tool_invocation',
    }, { ...context, executionContext, scopeAccumulator })
    expect(await replay(['excluded'])).toContain('did not run')
    expect(execute).not.toHaveBeenCalled()
    const withheld = await replay([])
    expect(withheld).toContain('Check its status')
    expect(withheld).not.toContain('private response')
    expect(scopeAccumulator.sensitivity).toBe('public')
    expect(execute).toHaveBeenCalledOnce()
  })

  it('rechecks assistant authoring limits on approval and allows writes above the member read clearance', async () => {
    const execute = vi.fn(async () => ({ data: 'action ran' }))
    const tool = buildTool({
      name: 'sendThing', description: 'Send a thing', isReadOnly: false, execute,
      inputSchema: z.object({
        sensitivity: z.enum(['internal', 'confidential']),
        compartments: z.array(z.string()),
        projectIds: z.array(z.string()),
      }),
    })
    const replay = (suspendedToolInput: unknown) => resolveResumeOutcomeNote(toolMap(tool), {
      suspendedToolName: tool.name, suspendedToolInput, approvalStatus: 'approved',
      rejectReason: null, answerText: null, approvalKind: 'tool_invocation',
    }, { ...context, clearance: 'public', assistantClearance: 'internal',
      assistantCompartments: ['team:design'], assistantProjectIds: ['project-design'] })
    const allowed = { sensitivity: 'internal', compartments: ['team:design'], projectIds: ['project-design'] }

    expect(await replay({ ...allowed, sensitivity: 'confidential' })).toContain('sensitivity_exceeds_clearance')
    expect(await replay({ ...allowed, compartments: ['team:support'] })).toContain('compartment_not_granted')
    expect(await replay({ ...allowed, projectIds: ['project-support'] })).toContain('project_not_granted')
    expect(execute).not.toHaveBeenCalled()
    expect(await replay(allowed)).toContain('action ran')
    expect(execute).toHaveBeenCalledOnce()
  })

  it('rechecks the actor Department tier even when the destination would admit the read', async () => {
    const destination = { clearance: 'confidential' as const, compartments: null, projectIds: null }
    const executionContext = createExecutionContext({
      identity: { kind: 'system', purpose: 'session_resume', jobId: 'fixture-approval' },
      ownership: { kind: 'workspace', workspaceId: 'workspace' },
      access: { userId: context.userId, workspaceId: 'workspace', assistantId: context.assistantId,
        assistantKind: 'standard', ...destination, mutationCompartments: [], visibilityAssistantIds: [context.assistantId],
        departmentRead: { workspaceId: 'workspace', userId: context.userId, assistantId: context.assistantId,
          base: 'public', departments: { design: 'internal', support: 'public' },
          contextDepartment: null, binding: null, cap: null },
      },
      writeDefaults: { compartments: [], projectIds: [] }, destination, lifecycle: { ...context },
      authority: { assertCurrent: async () => {}, execute: run => run() },
    })
    const execute = vi.fn(async () => ({ data: 'restricted response',
      scopeEvidence: { sensitivity: 'internal' as const, compartments: ['team:support'] } }))
    const tool = buildTool({
      name: 'lookup', description: 'Look up a thing', isReadOnly: true, execute,
      inputSchema: z.object({ sensitivity: z.literal('internal'), compartments: z.array(z.string()) }),
    })
    const replay = (compartment: string) => resolveResumeOutcomeNote(toolMap(tool), {
      suspendedToolName: tool.name, suspendedToolInput: { sensitivity: 'internal', compartments: [compartment] },
      approvalStatus: 'approved', rejectReason: null, answerText: null, approvalKind: 'tool_invocation',
    }, { ...context, executionContext })
    expect(await replay('team:support')).toContain('did not run')
    expect(execute).not.toHaveBeenCalled()
    const withheld = await replay('team:design')
    expect(withheld).toContain('cannot receive')
    expect(withheld).not.toContain('restricted response')
    expect(execute).toHaveBeenCalledOnce()
  })

  it('approved: runs the suspended tool and reports success', async () => {
    const note = await resolveResumeOutcomeNote(
      toolMap(okTool),
      {
        suspendedToolName: 'sendThing',
        suspendedToolInput: { to: 'alice@example.com' },
        approvalStatus: 'approved',
        rejectReason: null,
        answerText: null,
        approvalKind: 'tool_invocation',
      },
      context,
    )
    expect(note).toMatch(/executed successfully/i)
    expect(note).toContain('sent to alice@example.com')
  })

  it('approved: missing tool resolves to a graceful note (no throw)', async () => {
    const note = await resolveResumeOutcomeNote(
      toolMap(),
      {
        suspendedToolName: 'sendThing',
        suspendedToolInput: { to: 'alice@example.com' },
        approvalStatus: 'approved',
        rejectReason: null,
        answerText: null,
        approvalKind: 'tool_invocation',
      },
      context,
    )
    expect(note).toMatch(/no longer available/i)
  })

  it('approved: invalid frozen input resolves to a graceful note', async () => {
    const note = await resolveResumeOutcomeNote(
      toolMap(okTool),
      {
        suspendedToolName: 'sendThing',
        suspendedToolInput: { wrong: 'shape' },
        approvalStatus: 'approved',
        rejectReason: null,
        answerText: null,
        approvalKind: 'tool_invocation',
      },
      context,
    )
    expect(note).toMatch(/arguments are no longer valid/i)
  })

  it('approved: a tool returning isError is reported as a failure', async () => {
    const errTool = buildTool({
      name: 'sendThing',
      description: 'send a thing',
      inputSchema: z.object({ to: z.string() }),
      isReadOnly: false,
      isConcurrencySafe: false,
      async execute() {
        return { data: 'quota exceeded', isError: true }
      },
    })
    const note = await resolveResumeOutcomeNote(
      toolMap(errTool),
      {
        suspendedToolName: 'sendThing',
        suspendedToolInput: { to: 'alice@example.com' },
        approvalStatus: 'approved',
        rejectReason: null,
        answerText: null,
        approvalKind: 'tool_invocation',
      },
      context,
    )
    expect(note).toMatch(/failed/i)
    expect(note).toContain('quota exceeded')
  })

  it('approved: a tool that throws resolves to a graceful note (no throw)', async () => {
    const throwTool = buildTool({
      name: 'sendThing',
      description: 'send a thing',
      inputSchema: z.object({ to: z.string() }),
      isReadOnly: false,
      isConcurrencySafe: false,
      async execute() {
        throw new Error('connection reset')
      },
    })
    const note = await resolveResumeOutcomeNote(
      toolMap(throwTool),
      {
        suspendedToolName: 'sendThing',
        suspendedToolInput: { to: 'alice@example.com' },
        approvalStatus: 'approved',
        rejectReason: null,
        answerText: null,
        approvalKind: 'tool_invocation',
      },
      context,
    )
    expect(note).toMatch(/threw an error/i)
    expect(note).toContain('connection reset')
  })

  it('rejected: surfaces the reject reason and does not run the tool', async () => {
    let ran = false
    const spyTool = buildTool({
      name: 'sendThing',
      description: 'send a thing',
      inputSchema: z.object({ to: z.string() }),
      isReadOnly: false,
      isConcurrencySafe: false,
      async execute() {
        ran = true
        return { data: 'ok' }
      },
    })
    const note = await resolveResumeOutcomeNote(
      toolMap(spyTool),
      {
        suspendedToolName: 'sendThing',
        suspendedToolInput: { to: 'alice@example.com' },
        approvalStatus: 'rejected',
        rejectReason: 'too risky',
        answerText: null,
        approvalKind: 'tool_invocation',
      },
      context,
    )
    expect(note).toMatch(/declined/i)
    expect(note).toContain('too risky')
    expect(ran).toBe(false)
  })

  it('expired: reports the action was not performed', async () => {
    const note = await resolveResumeOutcomeNote(
      toolMap(okTool),
      {
        suspendedToolName: 'sendThing',
        suspendedToolInput: { to: 'alice@example.com' },
        approvalStatus: 'expired',
        rejectReason: null,
        answerText: null,
        approvalKind: 'tool_invocation',
      },
      context,
    )
    expect(note).toMatch(/expired/i)
    expect(note).toMatch(/not performed/i)
  })

  // askQuestion suspend-resume — kind='question' branch.
  // See docs/architecture/engine/askquestion-suspend-resume.md.
  it('question approved: outcome note carries the user answer back to the loop', async () => {
    const note = await resolveResumeOutcomeNote(
      toolMap(okTool),
      {
        suspendedToolName: 'askQuestion',
        suspendedToolInput: { question: 'Which MeshJS?' },
        approvalStatus: 'approved',
        rejectReason: null,
        answerText: 'the Cardano SDK',
        approvalKind: 'question',
      },
      context,
    )
    expect(note).toMatch(/Resumed after question/i)
    expect(note).toContain('the Cardano SDK')
    // Should never reference the legacy "tool executed" verbiage for a question.
    expect(note).not.toMatch(/executed successfully/i)
  })

  it('question rejected (cancelled): asks the model to acknowledge cancellation', async () => {
    const note = await resolveResumeOutcomeNote(
      toolMap(okTool),
      {
        suspendedToolName: 'askQuestion',
        suspendedToolInput: { question: 'Which MeshJS?' },
        approvalStatus: 'rejected',
        rejectReason: 'cancelled',
        answerText: null,
        approvalKind: 'question',
      },
      context,
    )
    expect(note).toMatch(/cancel/i)
    expect(note).not.toMatch(/declined the pending action/i)
  })

  it('question expired: tells the model no answer came in', async () => {
    const note = await resolveResumeOutcomeNote(
      toolMap(okTool),
      {
        suspendedToolName: 'askQuestion',
        suspendedToolInput: { question: 'Which MeshJS?' },
        approvalStatus: 'expired',
        rejectReason: null,
        answerText: null,
        approvalKind: 'question',
      },
      context,
    )
    expect(note).toMatch(/expired/i)
    expect(note).toMatch(/no answer/i)
  })

  it('question approved with empty answerText: falls back to a generic continuation note', async () => {
    const note = await resolveResumeOutcomeNote(
      toolMap(okTool),
      {
        suspendedToolName: 'askQuestion',
        suspendedToolInput: { question: 'Which MeshJS?' },
        approvalStatus: 'approved',
        rejectReason: null,
        answerText: '',
        approvalKind: 'question',
      },
      context,
    )
    expect(note).toMatch(/empty answer/i)
  })
})

describe('[COMP:brain/session-resume-worker] durable execution policy', () => {
  it('restores the logical tier budget without pinning a serving alias', () => {
    expect(resolveDurableResumePolicy({ selectedTier: 'max' }, 'gemini-flash')).toMatchObject({
      logicalModel: MODEL_MAP.max,
      logicalTier: 'max',
      budget: { maxTurns: 100, maxToolCalls: 100 },
    })
  })

  it('fails closed for explicit metered replay instead of silently switching tier', () => {
    expect(() => resolveDurableResumePolicy({
      selectedTier: 'pro',
      selectedMeteredModel: 'qwen3.7-plus',
    }, 'gemini-flash')).toThrow(/does not support explicit metered model/)
  })
})

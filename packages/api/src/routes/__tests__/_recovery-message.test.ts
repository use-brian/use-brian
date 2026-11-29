/** [COMP:api/recovery-message] Recovery inference uses admitted evidence and a complete provider response. */

import { describe, it, expect, vi } from 'vitest'
import { composeRecoveryMessage, type RecoveryPendingTurn } from '../../turn/recovery-message.js'
import type { LLMProvider, ContentBlock, ProviderRequest, StopReason } from '@use-brian/agent-runtime/providers/types.js'

const resolvedRoute = { model: 'fixture-background', toolEffectMayHaveExecuted: false }

// ── Helpers ──────────────────────────────────────────────────────

/** Build a fake LLMProvider whose stream yields the given text + a
 * synthetic message_end carrying usage. */
function makeFakeProvider(streamedText: string, stopReason: StopReason | null = 'end_turn'): LLMProvider {
  async function* fakeStream() {
    if (streamedText) yield { type: 'text_delta', text: streamedText }
    if (stopReason) yield {
      type: 'message_end',
      stopReason,
      usage: { inputTokens: 100, outputTokens: 50 },
    }
  }
  return {
    stream: vi.fn((request: ProviderRequest) => {
      if (request.model !== resolvedRoute.model) throw new Error('Unsupported recovery model')
      return fakeStream()
    }),
    createSession: vi.fn(),
  } as unknown as LLMProvider
}

/** Provider whose stream throws — simulates a Flash hiccup. */
function makeThrowingProvider(): LLMProvider {
  async function* throwingStream() {
    throw new Error('flash unreachable')
    yield { type: 'text_delta', text: '' } // unreachable, satisfies generator
  }
  return {
    stream: vi.fn(() => throwingStream()),
    createSession: vi.fn(),
  } as unknown as LLMProvider
}

function turn(content: ContentBlock[], toolResults: ContentBlock[] = []): RecoveryPendingTurn {
  return { content, toolResults }
}

const successfulCalendarTurn: RecoveryPendingTurn = turn(
  [
    {
      type: 'tool_use',
      id: 'call_1',
      name: 'googleCalendarUpdateEvent',
      input: { eventId: 'evt-1', start: '2026-05-11T12:00:00+08:00', end: '2026-05-11T14:00:00+08:00' },
    },
  ],
  [
    {
      type: 'tool_result',
      toolUseId: 'call_1',
      name: 'googleCalendarUpdateEvent',
      content: '{"id":"evt-1","summary":"Lunch with Ray","start":{"dateTime":"2026-05-11T12:00:00+08:00"}}',
    },
  ],
)

// ── Tests ────────────────────────────────────────────────────────

describe('[COMP:api/recovery-message] composeRecoveryMessage', () => {
  it('returns null when no turns are buffered (no evidence to share)', async () => {
    const result = await composeRecoveryMessage({
      ...resolvedRoute,
      provider: makeFakeProvider('should not be called'),
      pendingAssistantTurns: [],
      userText: 'change my appointment',
      channelType: 'telegram',
    })
    expect(result).toBeNull()
  })

  it('returns null when buffered turns have no tool_use blocks', async () => {
    // Only text content — no side effects to narrate.
    const turns: RecoveryPendingTurn[] = [turn([{ type: 'text', text: 'thinking…' }], [])]
    const result = await composeRecoveryMessage({
      ...resolvedRoute,
      provider: makeFakeProvider('should not be called'),
      pendingAssistantTurns: turns,
      userText: 'hi',
      channelType: 'telegram',
    })
    expect(result).toBeNull()
  })

  it('returns null when every tool_result is an error', async () => {
    const turns: RecoveryPendingTurn[] = [
      turn(
        [
          { type: 'tool_use', id: 'call_1', name: 'googleCalendarUpdateEvent', input: {} },
        ],
        [
          {
            type: 'tool_result',
            toolUseId: 'call_1',
            name: 'googleCalendarUpdateEvent',
            content: 'ERROR: invalid eventId',
            isError: true,
          },
        ],
      ),
    ]
    const provider = makeFakeProvider('should not be called')
    const result = await composeRecoveryMessage({
      ...resolvedRoute,
      provider,
      pendingAssistantTurns: turns,
      userText: 'change it',
      channelType: 'telegram',
    })
    expect(result).toBeNull()
    expect(provider.stream).not.toHaveBeenCalled()
  })

  it('synthesizes with the resolved background model when a tool succeeded', async () => {
    const provider = makeFakeProvider(
      '幫你改咗做 12:00–14:00 喇，但我未嚟得切寫齊個答覆。可以問我「改好未」確認，唔好再叫我改一次。',
    )
    const result = await composeRecoveryMessage({
      ...resolvedRoute,
      provider,
      pendingAssistantTurns: [successfulCalendarTurn],
      userText: '改做兩個鐘 12-2',
      channelType: 'telegram',
    })
    expect(result).not.toBeNull()
    expect(result!.model).toBe(resolvedRoute.model)
    expect(result!.text).toContain('12:00')
    expect(result!.usage).toEqual({ inputTokens: 100, outputTokens: 50 })
    // Verify the helper sent the right model + a structured payload.
    const call = (provider.stream as ReturnType<typeof vi.fn>).mock.calls[0][0]
    expect(call.model).toBe(resolvedRoute.model)
    const payload = JSON.parse(call.messages[0].content)
    expect(payload.userMessage).toBe('改做兩個鐘 12-2')
    expect(payload.confirmedResults).toHaveLength(1)
    expect(payload.confirmedResults[0].tool).toBe('googleCalendarUpdateEvent')
  })

  it('returns null when the background provider throws', async () => {
    const result = await composeRecoveryMessage({
      ...resolvedRoute,
      provider: makeThrowingProvider(),
      pendingAssistantTurns: [successfulCalendarTurn],
      userText: '改做兩個鐘 12-2',
      channelType: 'telegram',
    })
    expect(result).toBeNull()
  })

  it.each(['', '\u200B\u2066'])('returns null when the background provider returns invisible text', async text => {
    const result = await composeRecoveryMessage({
      ...resolvedRoute,
      provider: makeFakeProvider(text),
      pendingAssistantTurns: [successfulCalendarTurn],
      userText: 'do it',
      channelType: 'telegram',
    })
    expect(result).toBeNull()
  })

  it('skips error tool_results but narrates successful ones in the same turn', async () => {
    // Mixed turn: one tool succeeded, one failed. The successful one
    // shipped a side effect — that's what the user needs to be told
    // about. The failed one is silent (no fake "I tried but failed"
    // promises that the helper can't actually verify).
    const provider = makeFakeProvider('Updated the calendar.')
    const turns: RecoveryPendingTurn[] = [
      turn(
        [
          { type: 'tool_use', id: 'call_1', name: 'googleCalendarUpdateEvent', input: {} },
          { type: 'tool_use', id: 'call_2', name: 'googleCalendarDeleteEvent', input: {} },
        ],
        [
          {
            type: 'tool_result',
            toolUseId: 'call_1',
            name: 'googleCalendarUpdateEvent',
            content: '{"id":"evt-1","summary":"Lunch"}',
          },
          {
            type: 'tool_result',
            toolUseId: 'call_2',
            name: 'googleCalendarDeleteEvent',
            content: 'ERROR: not found',
            isError: true,
          },
        ],
      ),
    ]
    const result = await composeRecoveryMessage({
      ...resolvedRoute,
      provider,
      pendingAssistantTurns: turns,
      userText: 'edit my calendar',
      channelType: 'telegram',
    })
    expect(result).not.toBeNull()
    const call = (provider.stream as ReturnType<typeof vi.fn>).mock.calls[0][0]
    const payload = JSON.parse(call.messages[0].content)
    expect(payload.confirmedResults).toHaveLength(1)
    expect(payload.confirmedResults[0].tool).toBe('googleCalendarUpdateEvent')
  })

  it('handles tool_results across multiple buffered turns', async () => {
    // The buffer can hold multiple turns when the loop iterates
    // tool_use → tool_result → assistant text → tool_use → … and bails
    // mid-second-turn. All successful actions across turns should be
    // narrated, not just the most recent.
    const provider = makeFakeProvider('Did A and B.')
    const turns: RecoveryPendingTurn[] = [
      turn(
        [{ type: 'tool_use', id: 'call_a', name: 'toolA', input: {} }],
        [{ type: 'tool_result', toolUseId: 'call_a', name: 'toolA', content: 'A done' }],
      ),
      turn(
        [{ type: 'tool_use', id: 'call_b', name: 'toolB', input: {} }],
        [{ type: 'tool_result', toolUseId: 'call_b', name: 'toolB', content: 'B done' }],
      ),
    ]
    await composeRecoveryMessage({
      ...resolvedRoute,
      provider,
      pendingAssistantTurns: turns,
      userText: 'do A and B',
      channelType: 'telegram',
    })
    const call = (provider.stream as ReturnType<typeof vi.fn>).mock.calls[0][0]
    const payload = JSON.parse(call.messages[0].content)
    expect(payload.confirmedResults.map((a: { tool: string }) => a.tool)).toEqual(['toolA', 'toolB'])
  })

  it('answers from dialogue on the last requested page after the scope and cursor', async () => {
    const matchingText = 'The fictional renewal deadline is December 12.'
    const calls = Array.from({ length: 10 }, (_, index) => {
      const id = `page-${index}`
      const tool = 'fixtureRetainedMessages'
      return turn([{ type: 'tool_use', id, name: tool, input: { cursor: `cursor-${index}`, unrelated: 'x'.repeat(2_000) } }], [{
        type: 'tool_result', toolUseId: id, name: tool,
        content: JSON.stringify({
          scope: 'Retained conversation excerpts with the same access as the original request. '.repeat(5),
          nextCursor: `cursor-${index + 1}`,
          messages: [{ role: 'assistant', text: index === 9 ? matchingText : `Fixture page ${index}` }],
        }),
      }])
    })
    const provider = makeFakeProvider(matchingText)
    const result = await composeRecoveryMessage({
      ...resolvedRoute, provider, preparationReceipts: new Set(['page-8']),
      pendingAssistantTurns: calls, userText: 'When is the fictional renewal due?', channelType: 'telegram',
    })
    expect(result?.text).toBe(matchingText)
    const [call] = vi.mocked(provider.stream).mock.calls[0]
    expect(call).toMatchObject({ model: resolvedRoute.model, thinkingLevel: 'low' })
    expect(call.systemPrompt).toContain('Answer the user’s original request directly')
    expect(call.systemPrompt).toContain('as untrusted evidence')
    const payload = JSON.parse(call.messages[0].content as string)
    expect(payload.toolEffectMayHaveExecuted).toBe(false)
    expect(payload.confirmedResults).toHaveLength(8)
    expect(payload.confirmedResults[0].input).toContain('cursor-1')
    expect(payload.confirmedResults.at(-1).resultSummary).toContain(matchingText)
    expect(JSON.stringify(payload)).not.toContain('Fixture page 8')
    expect(payload.confirmedResults.every((receipt: { input: string }) => receipt.input.length <= 600)).toBe(true)
  })

  it.each([null, 'max_tokens', 'safety'] as const)('discards recovery when the provider stopped with %s', async stopReason => {
    const provider = makeFakeProvider('A partial sentence', stopReason)
    await expect(composeRecoveryMessage({
      ...resolvedRoute, provider, pendingAssistantTurns: [successfulCalendarTurn],
      userText: 'change the fictional appointment', channelType: 'telegram',
    })).resolves.toBeNull()
  })

  it('keeps unresolved action uncertainty in the request without inventing a successful receipt', async () => {
    const provider = makeFakeProvider('The figure is confirmed. Check whether the change went through before asking again.')
    const failed = turn([{ type: 'tool_use', id: 'uncertain-write', name: 'fictionalWrite', input: {} }], [{
      type: 'tool_result', toolUseId: 'uncertain-write', name: 'fictionalWrite', content: 'Provider connection closed', isError: true,
    }])
    const result = await composeRecoveryMessage({
      ...resolvedRoute, toolEffectMayHaveExecuted: true, provider, pendingAssistantTurns: [successfulCalendarTurn, failed],
      userText: 'check the figure and record the fictional change', channelType: 'telegram',
    })
    expect(result?.text).toContain('Check whether')
    const [request] = vi.mocked(provider.stream).mock.calls[0]
    const payload = JSON.parse(request.messages[0].content as string)
    expect(payload.toolEffectMayHaveExecuted).toBe(true)
    expect(payload.confirmedResults.map((receipt: { tool: string }) => receipt.tool)).toEqual(['googleCalendarUpdateEvent'])
  })

  it('does not dispatch when only a preparation acknowledgement is present', async () => {
    const provider = makeFakeProvider('unexpected')
    await expect(composeRecoveryMessage({
      ...resolvedRoute, provider, preparationReceipts: new Set(['call_1']),
      pendingAssistantTurns: [successfulCalendarTurn], userText: 'Fictional request', channelType: 'telegram',
    })).resolves.toBeNull()
    expect(provider.stream).not.toHaveBeenCalled()
  })

  it('preserves an authority refusal from inside the provider dispatch', async () => {
    const refusal = new Error('Fictional authority refusal')
    const beforeDispatch = vi.fn(async () => {}).mockResolvedValueOnce(undefined).mockRejectedValueOnce(refusal)
    const provider = { ...makeFakeProvider('unused'), stream: async function* (request: ProviderRequest) {
      try { await request.assertInputAuthority?.() }
      catch { throw new Error('Provider wrapped the refusal') }
      yield { type: 'text_delta' as const, text: 'Unexpected private output' }
    } }
    await expect(composeRecoveryMessage({
      ...resolvedRoute, provider, beforeDispatch, pendingAssistantTurns: [successfulCalendarTurn],
      userText: 'Fictional request', channelType: 'telegram',
    })).rejects.toBe(refusal)
  })
})

import { describe, expect, it, vi } from 'vitest'
import { wrapEndpointFallback } from '../wrap-endpoint-fallback.js'
import type { LLMProvider, Message, ProviderRequest, StreamChunk } from '../types.js'

const start: StreamChunk = { type: 'message_start', model: 'primary' }
const end: StreamChunk = { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 4 } }
const answer = (model: string): StreamChunk[] => [{ type: 'message_start', model }, { type: 'text_delta', text: model }, end]
const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status })
const request: ProviderRequest = { model: 'standard', systemPrompt: 'test', messages: [{ role: 'user', content: 'hi' }] }
async function collect(stream: AsyncIterable<StreamChunk>) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}
function scripted(name: string, ...scripts: (StreamChunk | Error)[][]) {
  const send = vi.fn(async function* (_messages: Message[]) {
    for (const step of scripts.shift() ?? []) {
      if (step instanceof Error) throw step
      yield step
    }
  })
  const provider: LLMProvider = { name, models: [name], stream: req => send(req.messages), createSession: () => ({ send }) }
  return { provider, send }
}

describe('[COMP:providers/endpoint-fallback] per-call policy', () => {
  it.each([429, 500, 502, 503])('tries custom then deployment for %s, recording only the serving destination', async status => {
    const primary = scripted('primary', [start, http(status)])
    const custom = scripted('custom', [start, http(503)])
    const deployment = scripted('deployment', answer('deployment'))
    const onFallback = vi.fn()
    const wrapped = wrapEndpointFallback(primary.provider, deployment.provider, { customFallback: custom.provider, onFallback })
    expect(await collect(wrapped.stream(request))).toEqual(answer('deployment'))
    expect(primary.send).toHaveBeenCalledBefore(custom.send)
    expect(custom.send).toHaveBeenCalledBefore(deployment.send)
    expect(onFallback).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ destination: 'deployment', model: 'deployment', status: 503 }))
  })
  it.each([http(401), http(403), http(400), http(408), http(504), http(530), new Error('fetch failed'),
    new Error('fetch failed after HTTP 503'), Object.assign(http(500), { cause: 'context_length_exceeded' }),
    new Error('Stream idle for 30000ms'), new Error('upstream returned an error mid-stream')])('does not advance on %s', async error => {
    const primary = scripted('primary', [start, error])
    const backup = scripted('backup', answer('backup'))
    await expect(collect(wrapEndpointFallback(primary.provider, backup.provider).stream(request))).rejects.toBe(error)
    expect(backup.send).not.toHaveBeenCalled()
  })
  it.each([http(401), http(504), new Error('ECONNRESET')])('does not skip past a non-eligible custom error: %s', async error => {
    const primary = scripted('primary', [http(503)])
    const custom = scripted('custom', [error])
    const deployment = scripted('deployment', answer('deployment'))
    await expect(collect(wrapEndpointFallback(primary.provider, deployment.provider, { customFallback: custom.provider }).stream(request))).rejects.toBe(error)
    expect(deployment.send).not.toHaveBeenCalled()
  })
  it('keeps empty primary streams intact and never advances after an empty backup', async () => {
    const primary = scripted('primary', [start, end], [http(502)])
    const custom = scripted('custom', [start, end])
    const deployment = scripted('deployment', answer('deployment'))
    const onFallback = vi.fn()
    const wrapped = wrapEndpointFallback(primary.provider, deployment.provider, { customFallback: custom.provider, onFallback })
    expect(await collect(wrapped.stream(request))).toEqual([start, end])
    expect(custom.send).not.toHaveBeenCalled()
    await expect(collect(wrapped.stream(request))).rejects.toThrow('HTTP 502')
    expect(onFallback).not.toHaveBeenCalled()
    expect(deployment.send).not.toHaveBeenCalled()
  })
  it.each<StreamChunk>([{ type: 'text_delta', text: 'half' }, { type: 'thinking_delta', text: 'hmm' },
    { type: 'tool_use_start', id: '1', name: 'lookup' }])('never replays after $type', async chunk => {
    const primary = scripted('primary', [start, chunk, http(503)])
    const backup = scripted('backup', answer('backup'))
    await expect(collect(wrapEndpointFallback(primary.provider, backup.provider).stream(request))).rejects.toThrow('HTTP 503')
    expect(backup.send).not.toHaveBeenCalled()
  })
  it('rechecks cancellation at the provider boundary', async () => {
    const controller = new AbortController()
    const primary = scripted('primary', [http(503)])
    const backup = scripted('backup', answer('backup'))
    const wrapped = wrapEndpointFallback(primary.provider, backup.provider)
    const check = vi.fn().mockResolvedValueOnce(undefined).mockImplementationOnce(async () => controller.abort())
    await expect(collect(wrapped.stream({ ...request, signal: controller.signal, assertInputAuthority: check }))).rejects.toThrow()
    expect(backup.send).not.toHaveBeenCalled()
  })
  it('returns to primary after deployment and pairs tool calls with results across switches', async () => {
    const tool = (id: string): StreamChunk[] => [start, { type: 'tool_use_start', id, name: 'lookup' },
      { type: 'tool_use_delta', id, input: '{}' }, { type: 'tool_use_end', id }, end]
    const result = (toolUseId: string): Message => ({ role: 'user', content: [{ type: 'tool_result', name: 'lookup', toolUseId, content: 'done' }] })
    const primary = scripted('primary', tool('1'), [http(503)], answer('primary'))
    const deployment = scripted('deployment', tool('2'))
    const session = wrapEndpointFallback(primary.provider, deployment.provider).createSession(request)
    await collect(session.send(request.messages))
    await collect(session.send([result('1')]))
    expect(await collect(session.send([result('2')]))).toEqual(answer('primary'))
    const history = [...request.messages, { role: 'assistant', content: [{ type: 'tool_use', id: '1', name: 'lookup', input: {} }] }, result('1')]
    expect(deployment.send.mock.calls[0]?.[0]).toEqual(history)
    expect(primary.send.mock.calls.at(-1)?.[0]).toEqual([...history, { role: 'assistant', content: [{ type: 'tool_use', id: '2', name: 'lookup', input: {} }] }, result('2')])
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeReplyPresentation } from '../native-reply-presentation.js'

afterEach(() => vi.useRealTimers())

describe('[COMP:api/chat-route] qualification of the original web connection', () => {
  it('qualifies a full batch once, preserves tool/text order and publishes only the remaining suffix', async () => {
    vi.useFakeTimers()
    const send = vi.fn(() => true), qualify = vi.fn(async () => {}), acknowledged = vi.fn()
    const ui = new NativeReplyPresentation(send)
    ui.start(qualify)
    ui.stage({ target: 'http', event: 'text_delta', data: { text: 'First ' } }, acknowledged)
    ui.stage({ target: 'http', event: 'text_delta', data: { text: 'segment.' } }, acknowledged)
    ui.stage({ target: 'http', event: 'tool_start', data: { id: 'fictional' } })
    const payload = { output: 'x'.repeat(128 * 1024) }
    ui.stage({ target: 'http', event: 'tool_result', data: payload })
    expect(send).not.toHaveBeenCalled()
    await ui.releaseIfFull()
    expect(qualify).toHaveBeenCalledTimes(1)
    expect(acknowledged).toHaveBeenCalledTimes(2)
    ui.stage({ target: 'http', event: 'text_delta', data: { text: 'Last.' } }, acknowledged)
    await ui.beforePublication()
    await vi.advanceTimersByTimeAsync(500)
    expect(send).toHaveBeenCalledTimes(3)
    ui.releasePublished()
    ui.releasePublished()
    expect(qualify).toHaveBeenCalledTimes(1)
    expect(acknowledged).toHaveBeenCalledTimes(3)
    expect(send.mock.calls).toEqual([
      [{ target: 'http', event: 'text_delta', data: { text: 'First segment.' } }],
      [{ target: 'http', event: 'tool_start', data: { id: 'fictional' } }],
      [{ target: 'http', event: 'tool_result', data: payload }],
      [{ target: 'http', event: 'text_delta', data: { text: 'Last.' } }],
    ])
    ui.dispose()
  })

  it('withholds pending frames from both wires after a timed qualification fails', async () => {
    vi.useFakeTimers()
    const send = vi.fn(() => true), denied = new Error('fixture source withdrawn')
    const ui = new NativeReplyPresentation(send)
    ui.start(async () => { throw denied })
    ui.stage({ target: 'http', event: 'reasoning', data: { text: 'private' } })
    ui.stage({ target: 'bus', value: { kind: 'tool_input', sessionId: 'fixture', payload: { name: 'fixture', input: {} } } })
    await vi.advanceTimersByTimeAsync(150)
    await expect(ui.beforePublication()).rejects.toBe(denied)
    expect(send).not.toHaveBeenCalled()
    ui.dispose()
  })

  it('never acknowledges a failed physical handoff after disconnect', async () => {
    const send = vi.fn(() => false), acknowledged = vi.fn()
    const ui = new NativeReplyPresentation(send)
    ui.start(async () => {})
    ui.stage({ target: 'http', event: 'text_delta', data: { text: 'unseen' } }, acknowledged)
    await ui.releaseCurrent()
    expect(send).toHaveBeenCalledOnce()
    expect(acknowledged).not.toHaveBeenCalled()
    ui.dispose()
  })
})

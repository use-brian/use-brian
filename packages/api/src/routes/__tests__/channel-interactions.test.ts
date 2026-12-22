import { describe, expect, it, vi } from 'vitest'
import { ChannelInteractions, confirmationMessage } from '../channel-interactions.js'

const scope = { channelType: 'slack', integrationId: 'integration', conversationId: 'conversation', senderId: 'sender', sessionId: 'thread' }
const prompt = { toolCallId: 'call', toolName: 'tool', serverName: 'server', input: { detail: 'input fallback' }, description: '', classification: null }

describe('shared channel controls', () => {
  it('does not consume a replaced Feishu room card after a pending admin check', async () => {
    const service = new ChannelInteractions()
    const room = { ...scope, channelType: 'feishu', senderId: '*room*' }
    const end = service.registerTurn(room, new AbortController(), { addresserId: 'original', onAbort: vi.fn() })
    const resolve = vi.fn()
    let dispose = service.register(room, prompt, { resolve } as never)
    service.bindMessage(room, 'call', 'card')
    try {
      const result = await service.handleRoom({ ...room, sessionId: 'card' },
        { kind: 'action', sourceMessageId: 'card', data: 'mcp_confirm:call:allow' },
        { senderId: 'admin', isAdmin: async () => {
          dispose()
          dispose = service.register(room, prompt, { resolve } as never)
          service.bindMessage(room, 'call', 'card')
          return true
        } })
      expect(result.status).toBe('unavailable')
      expect(resolve).not.toHaveBeenCalled()
    } finally { dispose(); end() }
  })

  it.each([' stop ', '/STOP', 'cancel', '/cancel', 'abort', '/abort', 'nevermind', '/nevermind', 'never mind', '/never mind'])('consumes %s, denies before abort and acknowledges once', text => {
    const service = new ChannelInteractions()
    const controller = new AbortController()
    const onAbort = vi.fn()
    const order: string[] = []
    const resolve = vi.fn(() => { expect(controller.signal.aborted).toBe(false); order.push('deny') })
    service.registerTurn(scope, controller, { onAbort })
    const dispose = service.register(scope, prompt, { resolve } as never, controller.signal)
    controller.signal.addEventListener('abort', () => order.push('abort'))
    expect(service.handle(scope, { kind: 'text', text }).handled).toBe(true)
    expect(order).toEqual(['deny', 'abort'])
    expect(resolve).toHaveBeenCalledWith('call', 'deny')
    expect(onAbort).toHaveBeenCalledOnce()
    expect(service.handle(scope, { kind: 'text', text }).handled).toBe(false)
    dispose()
  })

  it.each(['channelType', 'integrationId', 'conversationId', 'senderId', 'sessionId'])('cannot cancel a different %s', field => {
    const service = new ChannelInteractions()
    const controller = new AbortController()
    const dispose = service.registerTurn(scope, controller, { onAbort: vi.fn(), messageId: 'original' })
    const other = { ...scope, [field]: 'other' }
    expect(service.handle(other, { kind: 'text', text: 'stop' }).handled).toBe(false)
    expect(service.abortForEdit(other, 'original')).toBe(false)
    expect(controller.signal.aborted).toBe(false)
    dispose()
  })

  it.each(['approve', 'yes', 'deny', 'always allow', 'always deny', 'wq:question:0', 'mcp_confirm:call:allow', 'stop after replying'])('stop-only recovery never interprets %s', text => {
    const service = new ChannelInteractions()
    const controller = new AbortController()
    const resolve = vi.fn()
    const disposeTurn = service.registerTurn(scope, controller, { onAbort: vi.fn() })
    const disposeConfirmation = service.register(scope, prompt, { resolve } as never)
    try {
      expect(service.handleStop(scope, text)).toBe(false)
      expect(controller.signal.aborted).toBe(false)
      expect(resolve).not.toHaveBeenCalled()
    } finally { disposeConfirmation(); disposeTurn() }
  })

  it('stop-only recovery requires an existing turn at the exact scope', () => {
    const service = new ChannelInteractions()
    const controller = new AbortController()
    const resolve = vi.fn()
    const disposeTurn = service.registerTurn(scope, controller, { onAbort: vi.fn() })
    const disposeConfirmation = service.register(scope, prompt, { resolve } as never)
    try {
      expect(service.handleStop({ ...scope, senderId: 'other' }, 'stop')).toBe(false)
      expect(controller.signal.aborted).toBe(false)
      expect(resolve).not.toHaveBeenCalled()
      expect(service.handleStop(scope, '/STOP')).toBe(true)
      expect(resolve).toHaveBeenCalledExactlyOnceWith('call', 'deny')
      expect(controller.signal.aborted).toBe(true)
      expect(service.handleStop(scope, 'stop')).toBe(false)
    } finally { disposeConfirmation(); disposeTurn() }
  })

  it('cannot abort an unidentified turn on edit', () => {
    const service = new ChannelInteractions()
    const controller = new AbortController()
    service.registerTurn(scope, controller, { onAbort: vi.fn() })
    expect(service.abortForEdit(scope, undefined)).toBe(false)
    expect(service.abortForEdit(scope, 'next')).toBe(false)
    expect(controller.signal.aborted).toBe(false)
  })

  it('edits only the original message and never sends a stop acknowledgement', () => {
    const service = new ChannelInteractions()
    const controller = new AbortController()
    const onAbort = vi.fn()
    service.registerTurn(scope, controller, { onAbort, messageId: 'original' })
    expect(service.abortForEdit(scope, undefined)).toBe(false)
    expect(service.abortForEdit(scope, 'next')).toBe(false)
    expect(service.abortForEdit(scope, 'original')).toBe(true)
    expect(controller.signal.aborted).toBe(true)
    expect(onAbort).not.toHaveBeenCalled()
  })

  it('identity-safe cleanup cannot remove a successor and external abort unregisters', () => {
    const service = new ChannelInteractions()
    const old = new AbortController()
    const next = new AbortController()
    const dispose = service.registerTurn(scope, old, { onAbort: vi.fn() })
    service.registerTurn(scope, next, { onAbort: () => { throw new Error('delivery failed') } })
    dispose()
    expect(service.handle(scope, { kind: 'text', text: 'stop' }).handled).toBe(true)
    expect(next.signal.aborted).toBe(true)
    expect(old.signal.aborted).toBe(false)
    service.registerTurn(scope, old, { onAbort: vi.fn() })
    old.abort()
    expect(service.handle(scope, { kind: 'text', text: 'stop' }).handled).toBe(false)
  })

  it('preserves prompt input fallback', () => {
    expect(confirmationMessage(prompt).text).toContain('input fallback')
  })

  it('puts complete input behind Watch more only when compact details are requested', () => {
    const request = { ...prompt, displayLines: ['To: recipient@example.com', 'Body: Hello.\nBest regards, Sender', 'Attachment: receipt.pdf'] }
    const compact = confirmationMessage(request, { compactDetails: true })
    expect(compact.text).toContain('Allow this action?')
    expect(compact.text).not.toContain('Body:')
    expect(compact.collapsibleDetails).toBe(`Watch more\n${request.displayLines.join('\n')}`)
    expect(compact.actions).toEqual(confirmationMessage(request).actions)
    expect(confirmationMessage(request).collapsibleDetails).toBeUndefined()
    expect(confirmationMessage(request).text).toContain('Body: Hello.\nBest regards, Sender')
  })
})

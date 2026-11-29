import { randomUUID } from 'node:crypto'
import { inspect } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import { createExecutionContext, executionToolContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { SourceProtocolError } from '@use-brian/brian-app/connector'
import { admitModelInput, admitModelOutput } from '../../context-scope/admission.js'
import { chatTurnErrorEvent } from '../../routes/chat.js'

function fixture(cause: unknown) {
  const userId = randomUUID(), workspaceId = randomUUID(), assistantId = randomUUID()
  const assertCurrent = vi.fn(async () => { throw cause })
  const execution = createExecutionContext({
    identity: { kind: 'attended', principal: { kind: 'workspace_member', userId, authenticationKind: 'native_session' } },
    ownership: { kind: 'workspace', workspaceId },
    access: { workspaceId, userId, assistantId, assistantKind: 'primary', clearance: 'internal',
      compartments: [], mutationCompartments: [], projectIds: [], visibilityAssistantIds: [] },
    authority: { assertCurrent, execute: async operation => operation() },
    writeDefaults: { compartments: [], projectIds: [] },
    lifecycle: { sessionId: randomUUID(), channelId: 'fixture', channelType: 'web', abortSignal: new AbortController().signal },
  })
  const accumulator = new ContextScopeAccumulator()
  accumulator.note({ sources: [{ workspaceId, userId, assistantId, sensitivity: 'internal', compartments: [], projectIds: [],
    resourceKind: 'memory', resourceId: randomUUID(), version: '1' }] })
  return { context: { ...executionToolContext(execution, { appId: 'diagnostic-fixture' }), scopeAccumulator: accumulator }, assertCurrent }
}

describe('[COMP:api/external-source-access] private source failure diagnostics', () => {
  it.each([admitModelInput, admitModelOutput])(
    'preserves the cause for server logs without exposing it on the chat wire or allowing another admission', async guard => {
      const databaseError = Object.assign(new Error('Fictional private database timeout'), { code: '57014' })
      const cause = new Error('Fictional verification failed', { cause: databaseError })
      const f = fixture(cause)
      const error = await guard(f.context).catch(error => error)
      expect(error).toBeInstanceOf(SourceProtocolError)
      expect(error).toMatchObject({ code: 'source_unavailable', reason: 'authority_changed', retrySafe: false })
      expect(error.cause).toBe(cause)
      expect(inspect(error)).toContain('57014')
      expect(Object.getOwnPropertyDescriptor(error, 'cause')?.enumerable).toBe(false)
      expect(JSON.stringify(error)).not.toContain('Fictional')
      expect(chatTurnErrorEvent(error)).toEqual({ code: 'source_unavailable',
        error: 'Could not verify the source needed for this reply.', retrySafe: false, operationMayHaveExecuted: false })
      expect(JSON.stringify(chatTurnErrorEvent(error))).not.toContain('Fictional')
      await expect(guard(f.context)).rejects.toMatchObject({ code: 'source_access_denied', retrySafe: false })
      expect(f.assertCurrent).toHaveBeenCalledTimes(1)
    },
  )

  it('retains an existing protocol error and its original cause', async () => {
    const original = new SourceProtocolError('source_access_denied')
    Object.defineProperty(original, 'cause', { value: new Error('Fictional original refusal') })
    const f = fixture(original)
    await expect(admitModelInput(f.context)).rejects.toBe(original)
    expect(original.cause).toBeInstanceOf(Error)
    expect(chatTurnErrorEvent(original)).toEqual({ code: 'source_access_denied',
      error: 'This chat does not have access to the source needed for this reply.', retrySafe: false, operationMayHaveExecuted: false })
  })
})

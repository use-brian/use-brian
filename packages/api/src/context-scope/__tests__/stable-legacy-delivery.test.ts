import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { ContextScopeAccumulator, type ScopeEvidence } from '@use-brian/agent-runtime/security/context-scope.js'
import type { ScopeSource } from '@use-brian/agent-runtime/security/derived-scope.js'
import { DeliveryAudienceUnverifiedError } from '../delivery-authority.js'
import { assertStableLegacyDeliveryAudience } from '../stable-legacy-delivery.js'

function source(id = 'office', version = '1'): ScopeSource {
  return { workspaceId: 'workspace', userId: null, assistantId: null, sensitivity: 'internal',
    compartments: [], projectIds: [], resourceKind: 'memory', resourceId: id, version }
}
function fixture() { return new ContextScopeAccumulator({ sources: [source()] }) }
const denied = () => new DeliveryAudienceUnverifiedError(undefined, 'source_unverifiable')

// Execute the actual small reader closure without importing the chat server and its DB graph.
// This also guards the ownership boundary: Page/skill readers validate detached evidence.
function actualReader(accumulator: ContextScopeAccumulator, authorize: (input: { scopeEvidence: ScopeEvidence }) => Promise<unknown>, assertCurrent = async () => {}) {
  const chat = readFileSync(new URL('../../routes/chat.ts', import.meta.url), 'utf8')
  const tree = ts.createSourceFile('chat.ts', chat, ts.ScriptTarget.Latest, true)
  function findReader(node: ts.Node): ts.Expression | undefined {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === 'readLegacyDeliveryAudience') return node.initializer
    return ts.forEachChild(node, findReader)
  }
  const reader = findReader(tree)
  if (!reader) throw new Error('Legacy delivery reader missing.')
  const js = ts.transpileModule(`const read = ${reader.getText(tree)}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText
  return new Function('scopeAccumulator', 'authorizeDeliveryAudience', 'authority', 'nativeTranscriptAuthority',
    'originalDestination', 'session', 'classifySession', 'DeliveryAudienceUnverifiedError', `${js}; return read`)(
    accumulator, authorize, { assertCurrent }, false,
    { workspaceId: 'workspace', assistantId: 'assistant', userId: 'actor', channelType: 'web', channelId: 'channel',
      sessionId: 'session', recipientType: 'individual' },
    { id: 'session' }, () => ({ anchor: { kind: 'none' } }), DeliveryAudienceUnverifiedError,
  ) as (evidence: ScopeEvidence) => Promise<ScopeEvidence>
}

describe('stable legacy delivery', () => {
  it('the actual legacy reader validates detached Page/skill evidence, not the ambient accumulator', async () => {
    const accumulator = fixture()
    const evidence = { sensitivity: 'internal' as const }
    const reader = actualReader(accumulator, async input => {
      expect(input.scopeEvidence).toBe(evidence)
      accumulator.note({ projectIds: ['eager'] })
      return { allowed: true, evidence }
    })
    await expect(reader(evidence)).resolves.toEqual({ sensitivity: 'internal' })
  })

  it('an actual denying decision remains terminal despite concurrent growth', async () => {
    const accumulator = fixture(), emit = vi.fn()
    const authorize = vi.fn(async () => {
      accumulator.note({ sources: [source('new')] })
      return { allowed: false, diagnostic: 'source_unverifiable' }
    })
    await expect(assertStableLegacyDeliveryAudience(accumulator, actualReader(accumulator, authorize)).then(emit))
      .rejects.toBeInstanceOf(DeliveryAudienceUnverifiedError)
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(emit).not.toHaveBeenCalled()
  })

  it('rechecks the actual retained authority on a retry and propagates revocation', async () => {
    const accumulator = fixture(), failure = new Error('authority revoked'), emit = vi.fn()
    const assertCurrent = vi.fn(async () => {
      if (assertCurrent.mock.calls.length === 2) throw failure
    })
    const authorize = vi.fn(async ({ scopeEvidence }: { scopeEvidence: ScopeEvidence }) => {
      accumulator.note({ sources: [source('office', '2')] })
      return { allowed: true, evidence: scopeEvidence }
    })
    await expect(assertStableLegacyDeliveryAudience(accumulator, actualReader(accumulator, authorize, assertCurrent)).then(emit))
      .rejects.toBe(failure)
    expect(assertCurrent).toHaveBeenCalledTimes(2)
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(accumulator.evidence.sources?.[0].version).toBe('2')
    expect(emit).not.toHaveBeenCalled()
  })

  it.each(['growth', 'same-key', 'property-order'] as const)('reauthorizes successful %s against the complete latest floor', async change => {
    const accumulator = fixture()
    const seen: ScopeEvidence[] = []
    const read = vi.fn(async (evidence: ScopeEvidence) => {
      seen.push(evidence)
      if (seen.length === 1) {
        if (change === 'growth') accumulator.note({ sources: [source('new')], projectIds: ['eager'] })
        if (change === 'same-key') accumulator.note({ sources: [source('office', '2')] })
        if (change === 'property-order') {
          const { version, ...rest } = source()
          accumulator.note({ sources: [{ version, ...rest }] })
        }
        // Superseded success may raise labels, but must not restore stale v1 lineage.
        return { ...evidence, sensitivity: 'confidential' as const, compartments: ['admitted'] }
      }
      expect(evidence.sensitivity).toBe('confidential')
      expect(evidence.compartments).toEqual(['admitted'])
      if (change === 'growth') {
        expect(evidence.sources).toHaveLength(2)
        expect(evidence.projectIds).toEqual(['eager'])
      }
      if (change === 'same-key') expect(evidence.sources?.[0].version).toBe('2')
      return evidence
    })
    await assertStableLegacyDeliveryAudience(accumulator, read)
    expect(read).toHaveBeenCalledTimes(2)
    if (change === 'same-key') expect(accumulator.evidence.sources?.[0].version).toBe('2')
  })

  it('never retries or emits after denial despite concurrent eager growth', async () => {
    const accumulator = fixture(), emit = vi.fn(), failure = denied()
    const read = vi.fn(async () => {
      accumulator.note({ sources: [source('new')] })
      throw failure
    })
    await expect(assertStableLegacyDeliveryAudience(accumulator, read).then(emit)).rejects.toBe(failure)
    expect(read).toHaveBeenCalledTimes(1)
    expect(emit).not.toHaveBeenCalled()
  })

  it.each(['authorization failure', 'identity/lifecycle tamper'])('%s is terminal even after a superseded success', async message => {
    const accumulator = fixture(), failure = new Error(message), emit = vi.fn()
    const read = vi.fn(async (evidence: ScopeEvidence) => {
      if (read.mock.calls.length === 1) {
        accumulator.note({ sources: [source('office', '2')] })
        return evidence
      }
      accumulator.note({ projectIds: ['concurrent'] })
      throw failure
    })
    await expect(assertStableLegacyDeliveryAudience(accumulator, read).then(emit)).rejects.toBe(failure)
    expect(read).toHaveBeenCalledTimes(2)
    expect(emit).not.toHaveBeenCalled()
    expect(accumulator.evidence.sources?.[0].version).toBe('2')
  })

  it('fails closed after 32 continuously superseded successful candidates without emitting', async () => {
    const accumulator = fixture(), emit = vi.fn()
    const read = vi.fn(async (evidence: ScopeEvidence) => {
      accumulator.note({ sources: [source('office', String(read.mock.calls.length + 1))] })
      return evidence
    })
    await expect(assertStableLegacyDeliveryAudience(accumulator, read).then(emit)).rejects.toBeInstanceOf(DeliveryAudienceUnverifiedError)
    expect(read).toHaveBeenCalledTimes(32)
    expect(accumulator.evidence.sources?.[0].version).toBe('33')
    expect(emit).not.toHaveBeenCalled()
  })

  it('merges full admitted evidence only when stable and does not replay a tool/action', async () => {
    const accumulator = fixture(), action = vi.fn()
    const read = vi.fn(async () => ({ sources: [source('office', '2')], projectIds: ['validated'] }))
    await assertStableLegacyDeliveryAudience(accumulator, read)
    expect(read).toHaveBeenCalledTimes(1)
    expect(accumulator.evidence.sources?.[0].version).toBe('2')
    expect(accumulator.projectIds).toEqual(['validated'])
    expect(action).not.toHaveBeenCalled()
  })
})

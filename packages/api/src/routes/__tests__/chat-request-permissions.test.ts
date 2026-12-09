import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const source = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8')

describe('chat request permission ownership', () => {
  it('binds delivery to the original resolved execution without a snapshot provider', () => {
    expect(source).toContain('const executionInput: ResolveExecutionContextInput = {')
    expect(source).toContain('resolveExecutionContextSystem(executionInput)')
    expect(source).toMatch(/createTurnDeliveryAdmission\(executionContext, scopeAccumulator, session,\s*pageBoundTurn && conversationWriteFloor \? readPinnedEvidence : undefined\)/)
    expect(source).not.toContain('createExecutionPermissionSnapshots')
  })

  it('uses the request owner for native delivery and binds attended fallback replies', () => {
    expect(source).not.toContain('permissionContext.authorizeDelivery')
    expect(source).not.toContain('responsePermissionSnapshot')
    expect(source).not.toContain('nativeOutputBoundary')
    expect(source).toContain('originalReply: true as const, admitOutput: permissionContext.authorizeBufferedDelivery')
  })

  it('uses only local original-reply presentation checks and live model preparation authority', () => {
    expect(source).not.toContain('authorizeReplyModelInput')
    expect(source).not.toContain('if (fallbackReply || pageBoundTurn)')
    expect(source).toMatch(/if \(fallbackReply\) \{\s*admitPinnedEvidence = await pinOriginalReplyRecipients/)
    const helper = source.slice(source.indexOf('const assertDeliveryAudience ='), source.indexOf('const authorizePresentation ='))
    expect(helper).toContain('if (permissionContext) return permissionContext.authorizeBufferedDelivery({')
    expect(helper).not.toContain('authorizeDelivery(')
    expect(source).toContain('assertCurrent: permissionContext ? () => authority.assertCurrent() : assertDeliveryAudience')
    expect(source).toMatch(/permissionContext\s*\?\s*\{\s*permissionContext,\s*originalReply: true as const, admitOutput: permissionContext\.authorizeBufferedDelivery/)
  })

  it('registers the owner for cleanup immediately and disposes before awaited finalization', () => {
    const creation = source.indexOf('const permissionContext = nativeTranscriptAuthority')
    const capture = source.indexOf('requestPermissions = permissionContext', creation)
    expect(capture).toBeGreaterThan(creation)
    // No awaited call or early return can strand a successfully created owner.
    const handoff = source.slice(creation, capture)
    expect(handoff).not.toMatch(/\bawait\b|\breturn\b/)
    const cleanup = source.indexOf('} finally {\n      requestPermissions?.dispose()')
    expect(cleanup).toBeGreaterThan(capture)
    const finalization = source.indexOf('await turnOwner?.finish()', cleanup)
    expect(finalization).toBeGreaterThan(cleanup)
    expect(source.indexOf('requestPermissions?.dispose()', cleanup)).toBeLessThan(finalization)
  })
})

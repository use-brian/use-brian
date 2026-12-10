/** Host-only continuation of an admitted native web reply, not general write authority.
 * Permission decisions belong to loop entry and independent new reads. The
 * retained transcript keeps the original evidence for future history checks.
 * [COMP:api/native-turn-frame] */
import type { SessionContextAuthority } from '@use-brian/core/memory/session-state-types.js'
import type { ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { DerivedScopeError, type ResourceScope, type ScopeSource } from '@use-brian/agent-runtime/security/derived-scope.js'
import type { Session } from '../db/sessions.js'
import { turnAbortKind } from './abort-reason.js'

const brand: unique symbol = Symbol('admitted-native-reply-retention')
export type NativeReplyRetention = Readonly<{ [brand]: true }>
type Binding = {
  context: ToolContext
  authority: NonNullable<ToolContext['authority']>
  ceiling: NonNullable<ToolContext['executionContext']>['security']['ceiling']
  ceilingFootprint: string
  identityFootprint: string
  sessionId: string
  turnToken: string
  parent: ResourceScope
  destination: Pick<Session, 'assistantId' | 'channelType' | 'channelId' | 'userId' | 'contextGroupId' | 'contextProjectId' | 'contextCompartments'>
  assertBound: (stopped: boolean) => void
}
const bindings = new WeakMap<NativeReplyRetention, Binding>()
function changed(): never { throw new DerivedScopeError('scope_source_changed') }
function identityFootprint(execution: NonNullable<ToolContext['executionContext']>): string {
  return JSON.stringify([execution.identity, execution.ownership, execution.assistant.id,
    execution.security.access.workspaceId, execution.security.access.userId])
}

/** Called by the trusted turn owner only after full initial input admission. */
export function createNativeReplyRetention(context: ToolContext, session: Session, parent: ResourceScope,
  turnToken: string, assertBound: (stopped: boolean) => void): NativeReplyRetention {
  const { executionContext: execution, authority, scopeAccumulator } = context
  if (!execution || !authority || !scopeAccumulator || !turnToken || execution.security.authority !== authority
    || execution.identity.kind !== 'attended' || execution.identity.principal.kind !== 'workspace_member'
    || execution.identity.principal.authenticationKind !== 'native_session'
    || execution.identity.principal.userId !== execution.security.access.userId
    || execution.lifecycle.channelType !== 'web' || session.channelType !== 'web'
    || execution.lifecycle.sessionId !== session.id || execution.lifecycle.channelId !== session.channelId
    || execution.lifecycle.sessionPersisted === false || execution.ownership.kind !== 'workspace'
    || execution.ownership.workspaceId !== execution.security.access.workspaceId
    || parent.workspaceId !== execution.security.access.workspaceId || parent.assistantId !== null
    || parent.userId !== null && parent.userId !== execution.security.access.userId
    || execution.surface.readOnly || execution.surface.systemRead || execution.surface.clientSelfMemory) changed()
  assertBound(false)
  const admission = Object.freeze({ [brand]: true as const })
  bindings.set(admission, { context: { ...context }, authority, ceiling: execution.security.ceiling,
    ceilingFootprint: JSON.stringify(execution.security.ceiling), identityFootprint: identityFootprint(execution),
    sessionId: session.id, turnToken, parent: structuredClone(parent),
    destination: structuredClone({ assistantId: session.assistantId, channelType: session.channelType, channelId: session.channelId,
      userId: session.userId, contextGroupId: session.contextGroupId, contextProjectId: session.contextProjectId,
      contextCompartments: session.contextCompartments }), assertBound })
  return admission
}

/** Local identity/evidence checks only. No live permission or source query. */
export function admittedNativeReplyRetentionBinding(admission: NativeReplyRetention, authority: SessionContextAuthority,
  sources: readonly ScopeSource[], token: string, stopped: boolean) {
  const bound = bindings.get(admission), { execution, accumulator } = authority
  if (!bound || bound.context.executionContext !== execution || bound.context.scopeAccumulator !== accumulator
    || bound.authority !== execution.security.authority || execution.security.ceiling !== bound.ceiling
    || JSON.stringify(execution.security.ceiling) !== bound.ceilingFootprint
    || identityFootprint(execution) !== bound.identityFootprint || execution.lifecycle.sessionId !== bound.sessionId
    || execution.lifecycle.channelType !== bound.destination.channelType || execution.lifecycle.channelId !== bound.destination.channelId
    || token !== bound.turnToken || execution.lifecycle.sessionPersisted === false) changed()
  if (execution.lifecycle.abortSignal.aborted && (!stopped || turnAbortKind(execution.lifecycle.abortSignal) !== 'stop')) changed()
  bound.assertBound(stopped)
  // The caller may append a separately prepared annotation below, but it may
  // never substitute a different main-loop source set for this accumulator.
  const original = accumulator.evidence.sources ?? []
  const key = (source: ScopeSource) => JSON.stringify([source.workspaceId, source.userId, source.assistantId, source.sensitivity,
    [...source.compartments].sort(), [...source.projectIds].sort(), source.resourceKind, source.resourceId, source.version])
  const actual = new Set(sources.map(key)), expected = new Set(original.map(key))
  if (!expected.size || actual.size !== expected.size || [...actual].some(source => !expected.has(source))) changed()
  return { workspaceId: execution.security.access.workspaceId, sessionId: execution.lifecycle.sessionId,
    actorUserId: execution.security.access.userId, assistantId: execution.assistant.id, turnToken: token,
    parent: structuredClone(bound.parent), destination: structuredClone(bound.destination) }
}

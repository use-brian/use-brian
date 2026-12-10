import type { ToolContext } from '../tools/types.js'

const loopAdmissions = new WeakSet<Function>()

/** Only trusted host-created callbacks may retain a loop-start input proof. */
export function isLoopInputAdmission(check: unknown): check is (context: ToolContext) => Promise<void> {
  return typeof check === 'function' && loopAdmissions.has(check)
}

/** Admit accumulated input once, retaining only local continuation fences thereafter.
 * New tool reads/actions still require their own live authority.
 */
export function createLoopInputAdmission(
  check: (context: ToolContext) => Promise<void>,
  assertBound?: (context: ToolContext) => void,
): (context: ToolContext) => Promise<void> {
  let pinned: Pick<ToolContext, 'executionContext' | 'authority' | 'scopeAccumulator' | 'admitModelInput' | 'abortSignal'> | undefined
  let pending: Promise<void> | undefined
  let refused = false
  const unavailable = () => Object.assign(new Error('The model context is unavailable.'), {
    reason: 'authority_changed' as const, retrySafe: false,
  })
  const assertLocal = (context: ToolContext) => {
    if (refused) throw unavailable()
    context.abortSignal.throwIfAborted()
    pinned?.abortSignal.throwIfAborted()
    context.executionContext?.lifecycle.abortSignal.throwIfAborted()
    if (!pinned || context.executionContext !== pinned.executionContext || context.authority !== pinned.authority
      || context.scopeAccumulator !== pinned.scopeAccumulator || context.admitModelInput !== pinned.admitModelInput
      || (pinned.executionContext && pinned.executionContext.security.authority !== pinned.authority)) throw unavailable()
    assertBound?.(context)
  }
  const admission = async (context: ToolContext): Promise<void> => {
    pinned ??= { executionContext: context.executionContext, authority: context.authority,
      scopeAccumulator: context.scopeAccumulator, admitModelInput: context.admitModelInput, abortSignal: context.abortSignal }
    try {
      assertLocal(context)
      // Assign before calling host code, including synchronously reentrant code.
      pending ??= Promise.resolve().then(() => { assertLocal(context); return check(context) })
      await pending
      assertLocal(context)
    } catch (error) {
      refused = true
      throw error
    }
  }
  loopAdmissions.add(admission)
  return admission
}

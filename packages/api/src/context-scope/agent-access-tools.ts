import { withRoutineCalendarContext } from '@use-brian/core/engine/routine-read-ownership.js'
import { intersectScopeGrants } from '@use-brian/agent-runtime/security/context-scope.js'
import type { DepartmentReadGrant } from '@use-brian/agent-runtime/security/department-read.js'
import type { Tool, ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { runWithAgentAccess, currentAgentAccess } from '../db/client.js'
import { AuthorityChangedError, executeWithCurrentAuthority, isAuthorityChangedError } from './authority-lease.js'

/** Captured by the turn preparation owner, never selected by a surface tool context. */
export type ToolInvocationEffect = { started: boolean; readonly mayMutate: boolean }
export type ToolInvocationBinding = {
  assertContext(context: ToolContext, effect: ToolInvocationEffect): void
  execute<T>(operation: () => Promise<T>, effect: ToolInvocationEffect): Promise<T>
  notePotentialEffect?(): void
}

/**
 * Apply the trusted turn projection to every RLS-backed tool execution.
 * Wrapping the async generator itself is insufficient: its body runs on
 * iteration, after AsyncLocalStorage.run() has returned.
 */
export function bindToolsToAgentAccess(
  tools: ReadonlyMap<string, Tool>,
  access: {
    clearance: string | null | undefined
    compartments: string[] | null | undefined
    mutationCompartments?: string[] | null
    projectIds: string[] | null | undefined
    visibilityAssistantIds?: string[] | null
    sharedAudience?: boolean
    departmentRead?: DepartmentReadGrant
  },
  invocation?: ToolInvocationBinding,
): Map<string, Tool> {
  const scoped = new Map<string, Tool>()
  const projection = structuredClone(access)
  const assertContext = invocation?.assertContext, dispatch = invocation?.execute
  for (const [name, tool] of tools) {
    const execute = tool.execute.bind(tool)
    const mayMutate = !tool.isReadOnly
    scoped.set(name, {
      ...tool,
      execute: (input, context) => {
        const effect = { started: false, mayMutate }
        assertContext?.(context, effect)
        const canonical = context.executionContext?.security.access
        if (canonical && (canonical.userId !== context.userId
          || canonical.workspaceId !== (context.workspaceId ?? '')
          || canonical.assistantId !== context.assistantId)) throw new Error('access_actor_mismatch')
        // The canonical execution survives legacy call sites that project only
        // flat fields. Apply both ceilings so either may only narrow the other.
        const invoke = () => runWithAgentAccess({
          ...projection,
          workspaceId: context.workspaceId ?? undefined,
          userId: context.userId,
          visibilityAssistantIds: intersectScopeGrants(
            projection.visibilityAssistantIds ?? null, context.visibilityAssistantIds ?? null,
            context.assistantKind === 'primary' ? null : [context.assistantId],
          ),
        }, () => executeWithCurrentAuthority(() => {
          assertContext?.(context, effect)
          const active = currentAgentAccess()
          const derived = { ...context, ...(active ? { clearance: active.clearance, compartments: active.compartments,
            projectIds: active.projectIds, visibilityAssistantIds: active.visibilityAssistantIds,
            sharedAudience: active.sharedAudience ?? context.sharedAudience } : {}),
            mutationCompartments: active?.mutationCompartments }
          return withRoutineCalendarContext(context, derived, async () => {
            if (mayMutate) invocation?.notePotentialEffect?.()
            effect.started = true
            try { return await execute(input, derived) }
            finally { assertContext?.(context, effect) }
          })
        }))
        if (dispatch) return dispatch(() => {
          assertContext!(context, effect)
          return invoke()
        }, effect).then(result => {
          assertContext!(context, effect)
          // A cancelled write without a successful receipt may have committed.
          if (effect.started && mayMutate && context.abortSignal.aborted && result.isError === true) {
            throw new AuthorityChangedError(true)
          }
          return result
        }, error => {
          assertContext!(context, effect)
          if (effect.started && mayMutate && context.abortSignal.aborted && !isAuthorityChangedError(error)) {
            throw new AuthorityChangedError(true)
          }
          throw error
        })
        return canonical
          ? context.executionContext!.security.authority.execute(() => runWithAgentAccess(canonical, invoke))
          : invoke()
      },
    })
  }
  return scoped
}

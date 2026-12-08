/** Destination authority for deterministic workflow tool calls. [COMP:workflow/tool-delivery] */
import { ToolCallDeliverySchema } from '@use-brian/core/workflow/schemas.js'
import type { ExecutorDeps } from '@use-brian/core/workflow/executor.js'
import { createExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { destinationAllowsScope } from '@use-brian/agent-runtime/security/destination-scope.js'
import { scopeGrantContains, type ScopeEvidence } from '@use-brian/agent-runtime/security/context-scope.js'
import { bindWorkspaceCredentialDelegation, workspaceCredentialDelegation } from '@use-brian/agent-runtime/security/workspace-delegation.js'
import { runWithAgentAccess } from '../db/agent-access-context.js'
import { getApplicationExecutionBinding } from '../application-platform/execution-context.js'
import { AuthorityChangedError } from '../context-scope/authority-lease.js'
import { boundExecutionCeilingToDestination, intersectExecutionDestinations } from '../context-scope/execution-context.js'
import { assertScopeEvidenceFitsCeiling } from '../context-scope/caller-evidence.js'
import { createDeliveryAudienceAuthorizer } from '../context-scope/delivery-authority.js'
import type { ChannelIntegrationStore } from '../db/channel-integrations.js'
import { resolveWorkflowDeliveryDestination } from './channel-delivery.js'

function unavailable(): never {
  throw Object.assign(new Error('The tool cannot use this workflow delivery destination under its current permissions.'), {
    reason: 'delivery_audience_unverified', retrySafe: false,
  })
}

export function createWorkflowToolDeliveryAuthority(integrationStore?: ChannelIntegrationStore): NonNullable<ExecutorDeps['prepareToolDelivery']> {
  const authorizeAudience = createDeliveryAudienceAuthorizer({ integrationStore })
  return async input => {
    const { executionContext: original, turnScope, run } = input
    const delivery = ToolCallDeliverySchema.safeParse(input.deliver)
    if (!original || !turnScope || !delivery.success || delivery.data.channelId === 'current'
      || delivery.data.channelIntegrationId && !['telegram', 'feishu'].includes(delivery.data.channelType)
      || original.ownership.kind !== 'workspace' || original.ownership.workspaceId !== run.workspaceId
      || original.assistant.id !== input.assistantId || original.security.access.userId !== input.userId
      || getApplicationExecutionBinding(original)) unavailable()

    const abortSignal = input.abortSignal ? AbortSignal.any([input.abortSignal, original.lifecycle.abortSignal]) : original.lifecycle.abortSignal
    const parent = original.security.authority
    abortSignal.throwIfAborted()
    await parent.assertCurrent()
    const address = {
      workspaceId: run.workspaceId, assistantId: input.assistantId, userId: input.userId,
      channelType: delivery.data.channelType, channelId: delivery.data.channelId, channelIntegrationId: delivery.data.channelIntegrationId,
    }
    const bound = await resolveWorkflowDeliveryDestination(address, integrationStore)
    if (!bound || input.destinationBinding !== undefined && input.destinationBinding !== bound.binding) unavailable()
    const destination = original.security.destination ? intersectExecutionDestinations(original.security.destination, bound.scope) : bound.scope
    const ceiling = boundExecutionCeilingToDestination(original.security.ceiling, destination)
    const access = { ...original.security.access, ...ceiling,
      ...(bound.sharedAudience && { sharedAudience: true }) }
    let invalid = false
    const assertCurrent = async () => {
      abortSignal.throwIfAborted()
      if (invalid) unavailable()
      try {
        await parent.assertCurrent()
        if (!await bound.isCurrent()) unavailable()
      } catch (error) {
        invalid = true
        throw error
      }
      abortSignal.throwIfAborted()
    }
    const execute = <T>(operation: () => Promise<T>): Promise<T> => parent.execute(async () => {
      await assertCurrent()
      try {
        return await runWithAgentAccess(access, operation)
      } finally {
        try { await assertCurrent() } catch { throw new AuthorityChangedError(true) }
      }
    })
    const assertEvidence = async (evidence: ScopeEvidence) => {
      if (!destinationAllowsScope(destination, { sensitivity: evidence.sensitivity ?? 'public',
        compartments: evidence.compartments ?? [], projectIds: evidence.projectIds ?? [] })) unavailable()
      assertScopeEvidenceFitsCeiling(evidence, ceiling, 'caller')
      if (!(await authorizeAudience({ ...address, channelId: bound.channelId, scopeEvidence: evidence })).allowed) unavailable()
      await assertCurrent()
    }
    await assertEvidence(input.scopeEvidence)
    const executionContext = createExecutionContext({
      identity: original.identity, ownership: original.ownership, access, destination,
      writeDefaults: {
        compartments: turnScope.writeCompartments.filter(label => scopeGrantContains(ceiling.mutationCompartments, [label])),
        projectIds: turnScope.writeProjectIds.filter(id => scopeGrantContains(ceiling.projectIds, [id])),
      },
      provenance: original.security.provenance,
      // This execution is valid only under the live destination. A durable
      // child cannot restore the parent run's wider standalone authority.
      authority: { assertCurrent, execute },
      lifecycle: { ...original.lifecycle, abortSignal }, surface: original.surface, attribution: original.attribution,
    })
    const delegation = workspaceCredentialDelegation(original)
    if (delegation) bindWorkspaceCredentialDelegation(executionContext, delegation)
    return {
      channelId: bound.channelId, destinationBinding: bound.binding, executionContext, executeWithAuthority: execute, assertEvidence,
      turnScope: { ...turnScope, access: executionContext.security.access, effectiveCompartments: ceiling.compartments,
        effectiveProjectIds: ceiling.projectIds, writeCompartments: executionContext.security.writeDefaults.compartments,
        writeProjectIds: executionContext.security.writeDefaults.projectIds },
    }
  }
}

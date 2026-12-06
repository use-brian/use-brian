/** Trusted, invocation-local proof for the mailbox policy at native CRM dispatch. [COMP:crm/delivery-policy] */
import { AsyncLocalStorage } from 'node:async_hooks'
import { hasToolConfirmation } from '@use-brian/agent-runtime/mcp/policy.js'
import type { ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { crmOperationsSha256, type CrmOperationsActor, type CrmOperationsContext, type SendCrmMessageCommand } from './operations-types.js'

const confirmation = new AsyncLocalStorage<string>()
const key = (workspaceId: string, assistantId: string, actor: CrmOperationsActor, requestHash: string) =>
  crmOperationsSha256({ workspaceId, assistantId, actor, requestHash })

export function runCrmToolDelivery<T>(context: ToolContext, input: unknown, caller: CrmOperationsContext,
  command: SendCrmMessageCommand, send: () => Promise<T>): Promise<T> {
  if (!hasToolConfirmation(context, 'sendCrmMessage', input)) return send()
  return confirmation.run(key(caller.workspaceId, context.assistantId, caller.actor, crmOperationsSha256(command)), send)
}

export function confirmedCrmToolDelivery(workspaceId: string, assistantId: string, actor: CrmOperationsActor, requestHash?: string): boolean {
  return !!requestHash && confirmation.getStore() === key(workspaceId, assistantId, actor, requestHash)
}

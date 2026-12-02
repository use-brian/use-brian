import { z } from 'zod'
import { buildTool, type Tool } from '@use-brian/agent-runtime/tools/types.js'
import { missingToolCapability } from '@use-brian/agent-runtime/tools/capability-gate.js'
import { crmOperationsToolContext, crmOperationsToolFailure } from './operations-tools.js'
import type { CrmOperationsCommand, CrmOperationsServicePort } from './operations-types.js'

export const Uuid = z.string().uuid()
export const Key = z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_-]{0,62}$/)
export const OperationId = Uuid.describe('Stable operation id. Reuse the SAME id when retrying an uncertain result; never invent a new one to retry.')

export const PageFields = {
  cursor: z.string().min(1).max(4096).optional(),
  limit: z.number().int().min(1).max(100).default(50),
}

/** Keep port-specific input mappings in the tool catalogues; share their execution policy. */
export function commercialToolBuilders(options: { service: CrmOperationsServicePort }, scopeError: string) {
  const notScoped = () => ({ isError: true as const, data: scopeError })

  function read<Input extends z.ZodType>(name: string, description: string, inputSchema: Input,
    run: (workspaceId: string, viewer: { userId: string }, input: z.infer<Input>) => Promise<unknown>) {
    return buildTool<Input>({
      name, isReadOnly: true, description, inputSchema, requiresCapability: 'crm', homeAppToolSet: { app: 'crm', set: 'read' },
      async execute(input, context) {
        if (!context.workspaceId || !context.userId) return notScoped()
        try { return { data: await run(context.workspaceId, { userId: context.userId }, inputSchema.parse(input)) } }
        catch (error) { return crmOperationsToolFailure(error) }
      },
    })
  }

  function command<Input extends z.ZodType>(name: string, description: string, inputSchema: Input,
    toCommand: (input: z.infer<Input>) => CrmOperationsCommand, configure: boolean) {
    const gate = { requiresCapability: configure ? 'configure' : 'crm', homeAppToolSet: { app: 'crm', set: 'write' } } as const
    return buildTool<Input>({
      name, isReadOnly: false, description, inputSchema, ...gate, requiresConfirmation: configure,
      async execute(input, context) {
        const missing = missingToolCapability(gate as unknown as Tool, context.activeCapabilities)
        if (missing) return { isError: true, data: { error: 'not_authorized', requiredCapability: missing } }
        const caller = crmOperationsToolContext(context)
        if (!caller) return notScoped()
        try {
          return { data: await options.service.execute(configure
            ? { ...caller, authority: { ...caller.authority, canConfigure: true } } : caller, toCommand(inputSchema.parse(input))) }
        } catch (error) { return crmOperationsToolFailure(error) }
      },
    })
  }
  return { read, command }
}

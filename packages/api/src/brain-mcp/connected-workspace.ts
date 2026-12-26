import { z } from 'zod'
import { queryWithRLS } from '../db/client.js'
import { getAuthenticatedBrainCredentialCurrent, type BrainAuth } from './auth.js'
import { projectWorkspaceOperation } from './catalog-projection.js'
import type { BrainTool } from './tools.js'

export async function readConnectedWorkspace(userId: string, workspaceId: string) {
  const { rows } = await queryWithRLS<{ id: string; name: string }>(userId,
    `SELECT w.id, w.name FROM workspaces w JOIN workspace_members m ON w.id = m.workspace_id
      WHERE w.id = $1 AND m.user_id = $2 AND m.role IN ('owner','admin')`,
    [workspaceId, userId])
  return rows[0]
}

function identityResult(workspace?: { id: string; name: string }) {
  if (!workspace) return { isError: true, content: [{ type: 'text' as const, text: 'The authorized workspace is unavailable. Reconnect to Brian.' }] }
  return { content: [{ type: 'text' as const, text: JSON.stringify(workspace) }], structuredContent: workspace }
}

const identity = {
  name: 'getConnectedWorkspace',
  description: 'Which Brian am I using? Check the name and ID of the workspace authorized for this connection before a named save or recall.',
}

export function connectedWorkspaceTool(auth: BrainAuth): BrainTool {
  return {
    ...identity,
    inputSchema: {},
    async handler() {
      return identityResult(auth.actingUserId && await getAuthenticatedBrainCredentialCurrent(auth)?.()
        ? await readConnectedWorkspace(auth.actingUserId, auth.workspaceId) : undefined)
    },
  }
}

const binding = z.object({ workspaceId: z.string().uuid(), workspaceName: z.string() })

/** Project the admitted context read, including its live authority check, into the standard OAuth result. */
export function connectedWorkspaceAlias(inspect: BrainTool): BrainTool {
  return {
    ...identity,
    inputSchema: inspect.inputSchema,
    async handler(args, invocation) {
      // Compact discovery checks the alias revision. Its name differs from the native operation.
      const result = await inspect.handler(args, invocation?.schemaRevision
        ? { ...invocation, schemaRevision: projectWorkspaceOperation(inspect).schemaRevision } : invocation)
      if (result.isError) return result
      const parsed = binding.safeParse(result.structuredContent?.data)
      return identityResult(parsed.success ? { id: parsed.data.workspaceId, name: parsed.data.workspaceName } : undefined)
    },
  }
}

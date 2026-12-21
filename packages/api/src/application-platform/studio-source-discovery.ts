/** Signed Studio catalogs use the same source authority as private chat. [COMP:api/external-source-access] */
import type { Request } from 'express'
import { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import { getPool } from '../db/client.js'
import { resolveNativeApplicationModuleExecution } from './native-module-runtime.js'
import { getSharedConnectorSourceRuntimeFactory } from './source-runtime.js'

/** Pending and revoked profiles also prohibit ordinary bearer-only discovery.
 * Call only after resolving the exact instance in the caller's workspace. */
export async function requiresSignedDiscovery(workspaceId: string, instanceId: string) {
  const result = await getPool().query(
    'SELECT 1 FROM connector_source_profiles WHERE workspace_id=$1 AND original_connector_instance_id=$2 LIMIT 1',
    [workspaceId, instanceId],
  )
  return result.rows.length > 0
}

export async function discoverSignedTools(req: Request, target: {
  workspaceId: string; instanceId: string; assistantId: string; name: string; headers: Record<string, string>
}) {
  const { workspaceId, instanceId, assistantId, name, headers } = target
  const factory = getSharedConnectorSourceRuntimeFactory()
  if (!factory) throw new Error('Source discovery unavailable')
  const execution = await resolveNativeApplicationModuleExecution(req, workspaceId, assistantId)
  const accumulator = new ContextScopeAccumulator(execution.security.provenance)
  const runtime = await factory({ workspaceId, instanceId, execution, accumulator, headers })
  if (!runtime) throw new Error('Source discovery unavailable')
  const server = await runtime.discover(name)
  return {
    server,
    async assertCurrent() {
      if (factory !== getSharedConnectorSourceRuntimeFactory()) throw new Error('Source discovery unavailable')
      await runtime.assertCurrent()
    },
  }
}

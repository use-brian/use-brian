/** Signed Studio catalogs use the same source authority as private chat. [COMP:api/external-source-access] */
import { isDeepStrictEqual } from 'node:util'
import type { ConnectorCredentials } from '../db/connector-store.js'
import { buildConnectorAuthHeaders } from '../mcp/auth-headers.js'
import type { Request } from 'express'
import { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { hasSourceProfile, legacySourceAdmission } from './source-profile-admission.js'
import { resolveNativeApplicationModuleExecution } from './native-module-runtime.js'
import { getSharedConnectorSourceRuntimeFactory } from './source-runtime.js'

// A profile may be created while credentials, the remote catalog or policies
// are loading. Guard every MCP transport request and the final response.
export async function unsignedStudioDiscovery(workspaceId: string, instanceId: string,
  load: () => Promise<ConnectorCredentials | null>) {
  if (await hasSourceProfile(workspaceId, instanceId)) return null
  const credentials = await load()
  if (credentials?.type === 'bearer' && credentials.mcpSigningSecret) return null
  const checkProfile = legacySourceAdmission(workspaceId, instanceId)
  const assertCurrent = async () => {
    if (!isDeepStrictEqual(credentials, await load())) throw new Error('Connector credentials changed')
    await checkProfile()
  }
  const dispatch: FetchLike = async (url, init) => {
    await assertCurrent()
    return fetch(url, init)
  }
  return { dispatch, assertCurrent, headers: buildConnectorAuthHeaders(credentials) }
}

export async function discoverSignedTools(req: Request, target: {
  workspaceId: string; instanceId: string; assistantId: string; name: string
}) {
  const { workspaceId, instanceId, assistantId, name } = target
  const factory = getSharedConnectorSourceRuntimeFactory()
  if (!factory) throw new Error('Source discovery unavailable')
  const execution = await resolveNativeApplicationModuleExecution(req, workspaceId, assistantId)
  const accumulator = new ContextScopeAccumulator(execution.security.provenance)
  const runtime = await factory({ workspaceId, instanceId, execution, accumulator, headers: 'instance' })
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

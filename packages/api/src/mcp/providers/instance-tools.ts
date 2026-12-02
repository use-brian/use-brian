import type { Tool } from '@use-brian/agent-runtime/tools/types.js'
import { applyToolPolicies, injectInstanceVariants } from '../activation.js'
import { wrapToolsWithHealthProbe, type HealthReporter } from '../connector-health.js'
import type { ConnectorInstanceRef } from '../tool-names.js'
import { laneUnavailable, type BuiltinLane } from './lanes.js'
import type { ProviderActivationContext } from './types.js'

export type InstanceToolLane = BuiltinLane<{ connectorId: string; connected: boolean; url?: string | null }> & {
  credsOverride?: () => Promise<string | null>
  extraInstances?: ConnectorInstanceRef[]
  resolveInstanceCreds?: (instanceId: string) => Promise<string | null>
  healthProbe?: { report: HealthReporter; instanceId?: string | null }
}

/** Publish already grant-gated tools. Credential validation and client lifetimes belong to each builder. */
export async function collectInstanceTools(ctx: ProviderActivationContext, lane: InstanceToolLane, options: {
  provider: string
  label: string
  extraUnit: string
  notConnected: string
  buildPrimary: (unavailable: string[] | undefined) => Tool[] | Promise<Tool[] | undefined>
  buildExtra: (load: () => Promise<string | null>, governanceId: string, instanceId: string) => Tool[]
}): Promise<Tool[]> {
  const { provider, label } = options
  const { settingsStore, userId, extraInstances, resolveInstanceCreds, healthProbe } = lane
  const { assistantId, stores: { assistantConnectorStore } } = ctx
  const unavailable = laneUnavailable(ctx, lane)
  const connector = lane.connectors.find(c => c.connectorId === provider && c.connected)
  if (!connector) {
    unavailable?.push(options.notConnected)
    return []
  }
  const enabled = !assistantConnectorStore || await assistantConnectorStore.isEnabled(assistantId, provider)
  const primaryId = healthProbe?.instanceId ?? (connector as { id?: string }).id ?? null
  const tools = new Map<string, Tool>()
  try {
    if (enabled) {
      const built = await options.buildPrimary(unavailable)
      if (built) {
        const primary = healthProbe && primaryId ? wrapToolsWithHealthProbe(built, primaryId, healthProbe.report) : built
        for (const tool of await applyToolPolicies(primary, provider, settingsStore, assistantId, userId, unavailable)) {
          tools.set(tool.name, tool)
        }
      }
    }
    if (extraInstances?.length && resolveInstanceCreds) {
      await injectInstanceVariants({
        provider, extras: extraInstances, settingsStore, assistantId, userId, assistantConnectorStore, tools,
        buildToolsForInstance: (instance, governanceId) => {
          const variant = options.buildExtra(() => resolveInstanceCreds(instance.id), governanceId, instance.id)
          return healthProbe ? wrapToolsWithHealthProbe(variant, instance.id, healthProbe.report) : variant
        },
      })
    }
    console.debug(`[mcp-inject] ${label}: injected tools${extraInstances?.length ? ` (+${extraInstances.length} extra ${options.extraUnit}(s))` : ''}`)
  } catch (err) {
    console.error(`[mcp-inject] ${label} injection failed:`, err)
  }
  return [...tools.values()]
}

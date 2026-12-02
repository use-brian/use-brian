/**
 * WordPress managed-content provider (M3 WP2).
 *
 * See docs/architecture/integrations/mcp.md → "Provider activation".
 */
import { createWordPressTools } from '@use-brian/core/tools/base/wordpress.js'
import { promoteCachedFile } from '@use-brian/core/workspace-files/promote.js'
import { ctxFor as workspaceFilesCtxFor, errorMessage as workspaceFilesErrorMessage, workspaceGate as workspaceFilesGate } from '@use-brian/core/workspace-files/tool-helpers.js'
import type { Tool } from '@use-brian/agent-runtime/tools/types.js'
import { gateToolsOnActionGrants } from '../../safety/assert-action-allowed.js'
import { createWordPressApi, unpackWordPressCredentials, type WordPressCredentials } from '../../wordpress/client.js'
import { notConnectedNotice, expiredCredentialsNotice } from './notices.js'
import type { ProviderModule, ProviderActivationContext } from './types.js'
import { describeFactoryTools, inertPort, memoDescribe } from './describe.js'
import { runLanes } from './lanes.js'
import { collectInstanceTools, type InstanceToolLane } from './instance-tools.js'

// ── Built-in WordPress managed-content connector ────────────
// Three fixed tools over the OSS Use Brian Bridge. The bridge's registered
// page/slot catalog is the write boundary; credentials are a static WordPress
// Application Password tuple, one independently-bound tuple per site.

export type WordPressLane = InstanceToolLane

export async function activateWordPressLane(ctx: ProviderActivationContext, lane: WordPressLane): Promise<Tool[]> {
  const { assistantId, stores: { connectorStore, assistantConnectorGrantsStore } } = ctx
  const { credsOverride, userId } = lane
  const { filesApi, readCachedFile } = ctx.attachments

  const primaryCredentials = async (): Promise<string | null> => {
    if (credsOverride) return credsOverride()
    return (await connectorStore.getCredentials(userId, 'wordpress'))?.client_secret ?? null
  }

  const resolveTuple = async (load: () => Promise<string | null>): Promise<WordPressCredentials> => {
    const encoded = await load()
    const tuple = encoded ? unpackWordPressCredentials(encoded) : null
    if (!tuple) throw new Error('WordPress connector credentials are missing or invalid')
    return tuple
  }

  function buildTools(
    load: () => Promise<string | null>,
    governanceId: string = 'wordpress',
  ): Tool[] {
    const withApi = async <T>(call: (api: ReturnType<typeof createWordPressApi>) => Promise<T>): Promise<T> => {
      return call(createWordPressApi(await resolveTuple(load)))
    }
    return gateToolsOnActionGrants(createWordPressTools({
      getManagedPage: (page) => withApi((api) => api.getManagedPage(page)),
      updatePageText: (params) => withApi((api) => api.updatePageText(params)),
      replacePageImage: (params) => withApi((api) => api.replacePageImage(params)),
    }, {
      readFileBytes: filesApi
        ? async (context, idOrPath) => {
            const gate = workspaceFilesGate(context.workspaceId)
            if (gate) return { error: gate.data }
            const ctx = workspaceFilesCtxFor(context)
            let result = await filesApi.readBytes(ctx, idOrPath)
            if (!result.ok && result.error.kind === 'not_found' && readCachedFile) {
              const cached = await readCachedFile(idOrPath, {
                workspaceId: context.workspaceId!,
                userId: context.userId,
                assistantId: context.assistantId,
                assistantKind: context.assistantKind ?? 'standard',
                clearance: context.clearance,
                compartments: context.compartments,
              })
              if (cached) {
                const promoted = await promoteCachedFile(filesApi, ctx, cached)
                if (!promoted.ok) return { error: workspaceFilesErrorMessage(promoted.error) }
                result = await filesApi.readBytes(ctx, promoted.value.id)
              }
            }
            if (!result.ok) {
              return {
                error: workspaceFilesErrorMessage(result.error),
                notFound: result.error.kind === 'not_found',
              }
            }
            return {
              bytes: result.value.bytes,
              fileName: result.value.file.name,
              mimeType: result.value.file.mime,
            }
          }
        : undefined,
    }), 'wordpress', assistantConnectorGrantsStore, assistantId, governanceId)
  }

  return collectInstanceTools(ctx, lane, {
    provider: 'wordpress', label: 'WordPress', extraUnit: 'site',
    notConnected: notConnectedNotice('WordPress', 'managed page text and images'),
    buildPrimary: async (unavailable) => {
      const encoded = await primaryCredentials()
      if (!encoded || !unpackWordPressCredentials(encoded)) {
        unavailable?.push(expiredCredentialsNotice('WordPress'))
        return
      }
      return buildTools(primaryCredentials)
    },
    buildExtra: buildTools,
  })
}

export const wordpressProvider: ProviderModule<readonly WordPressLane[]> = {
  family: 'wordpress',
  describe: memoDescribe(() => describeFactoryTools('wordpress', { wordpress: () => createWordPressTools(inertPort('wordpress'), { readFileBytes: inertPort('wordpress files') }) })),
  activate: (ctx, lanes) => runLanes(lanes, (lane) => activateWordPressLane(ctx, lane)),
}

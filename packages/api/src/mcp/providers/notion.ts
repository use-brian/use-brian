/**
 * Notion provider (M3 WP2).
 *
 * See docs/architecture/integrations/mcp.md → "Provider activation".
 */
import { createNotionTools } from '@use-brian/core/tools/base/notion.js'
import type { Tool } from '@use-brian/agent-runtime/tools/types.js'
import { gateToolsOnActionGrants } from '../../safety/assert-action-allowed.js'
import { searchNotion, getNotionPage, getNotionDatabase, queryNotionDatabase, createNotionPage, updateNotionPage, appendNotionBlocks } from '../../notion/client.js'
import { getConnectorConfig } from '../../connector-config.js'
import { notConnectedNotice } from './notices.js'
import type { ProviderModule, ProviderActivationContext } from './types.js'
import { describeFactoryTools, inertPort, memoDescribe } from './describe.js'
import { runLanes } from './lanes.js'
import { bindToolCall } from './bind-tool-call.js'
import { collectInstanceTools, type InstanceToolLane } from './instance-tools.js'

// ── Built-in Notion connector ──────────────────────────────

export type NotionLane = InstanceToolLane

export async function activateNotionLane(ctx: ProviderActivationContext, lane: NotionLane): Promise<Tool[]> {
  if (!getConnectorConfig('notion')) return []
  const { assistantId, stores: { connectorStore, assistantConnectorGrantsStore } } = ctx
  const { credsOverride, userId } = lane

  // Notion uses a long-lived access token stored in client_secret. Build the
  // tool set bound to a given token source — reused per account.
  function buildTools(getAccessToken: () => Promise<string>, governanceId: string = 'notion'): Tool[] {
    const bind = bindToolCall(getAccessToken)
    return gateToolsOnActionGrants(createNotionTools({
      search: bind(searchNotion),
      getPage: bind(getNotionPage),
      getDatabase: bind(getNotionDatabase),
      queryDatabase: bind(queryNotionDatabase),
      createPage: bind(createNotionPage),
      updatePage: bind(updateNotionPage),
      appendBlocks: bind(appendNotionBlocks),
    }), 'notion', assistantConnectorGrantsStore, assistantId, governanceId)
  }

  async function getAccessToken(): Promise<string> {
    if (credsOverride) {
      const token = await credsOverride()
      if (!token) throw new Error('Notion not connected (team-native override returned no creds)')
      return token
    }
    const creds = await connectorStore.getCredentials(userId, 'notion')
    if (!creds) throw new Error('Notion not connected')
    return creds.client_secret
  }

  return collectInstanceTools(ctx, lane, {
    provider: 'notion', label: 'Notion', extraUnit: 'workspace',
    notConnected: notConnectedNotice('Notion', 'searching and updating Notion pages and databases'),
    buildPrimary: () => buildTools(getAccessToken),
    buildExtra: (load, governanceId, instanceId) => buildTools(async () => {
      const token = await load()
      if (!token) throw new Error(`Notion instance ${instanceId} has no credentials`)
      return token
    }, governanceId),
  })
}

export const notionProvider: ProviderModule<readonly NotionLane[]> = {
  family: 'notion',
  describe: memoDescribe(() => describeFactoryTools('notion', { notion: () => createNotionTools(inertPort('notion')) })),
  activate: (ctx, lanes) => runLanes(lanes, (lane) => activateNotionLane(ctx, lane)),
}
